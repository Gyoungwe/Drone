import { createHash } from "node:crypto";
import { type FSWatcher, lstatSync, watch } from "node:fs";
import type { DroneEvent } from "../types";
import { loadAllPlansChecked, resolveSafeDir, resolveSafeStoreDir } from "./research-plans";

const WATCHED_FILES = new Set([
	"plans.sqlite",
	"plans.sqlite-wal",
	"plans.sqlite-shm",
	"plans.sqlite-journal",
	"plans-ledger.json",
]);
const MAX_TRANSIENT_RETRIES = 3;

export interface ResearchPlansWatcherOptions {
	readonly agentDir: string;
	readonly emitEvent: (event: DroneEvent) => void;
	readonly debounceMs?: number;
	readonly retryMs?: number;
}
export interface ResearchPlansWatcher {
	start(): void;
	stop(): void;
}

interface WatcherCtx {
	readonly opts: ResearchPlansWatcherOptions;
	readonly debounceMs: number;
	readonly retryMs: number;
	readonly lastFingerprints: Map<string, string>;
	store: FSWatcher | null;
	watched: { dir: string; key: string } | null;
	parent: FSWatcher | null;
	debounce: ReturnType<typeof setTimeout> | null;
	retry: ReturnType<typeof setTimeout> | null;
	stopped: boolean;
	scanning: boolean;
	rescan: boolean;
	baselineReady: boolean;
	retries: number;
}

const foldName = (name: string): string =>
	process.platform === "win32" || process.platform === "darwin" ? name.toLowerCase() : name;
const fingerprintPlan = (plan: unknown): string =>
	createHash("sha256").update(JSON.stringify(plan)).digest("hex");

function closeWatcher(watcher: FSWatcher | null): null {
	try {
		watcher?.close();
	} catch {
		// Ignore close errors on already-closed watchers.
	}
	return null;
}

function statSafeStoreDir(agentDir: string): { dir: string; key: string } | null {
	const dir = resolveSafeStoreDir(agentDir);
	const st = dir ? lstatSync(dir, { throwIfNoEntry: false }) : null;
	return dir && st && !st.isSymbolicLink() && st.isDirectory() ? { dir, key: `${st.dev}:${st.ino}` } : null;
}

function openDirWatcher(
	dir: string,
	onChange: (filename: string | null) => void,
	onError: (watcher: FSWatcher) => void,
): FSWatcher | null {
	try {
		const watcher = watch(dir, (_ev, fn) => onChange(fn === null ? null : String(fn)));
		watcher.on("error", () => onError(watcher));
		watcher.unref?.();
		return watcher;
	} catch {
		return null;
	}
}

function detachStore(ctx: WatcherCtx): void {
	ctx.store = closeWatcher(ctx.store);
	ctx.watched = null;
}

function armTimer(ctx: WatcherCtx, kind: "scan" | "retry"): void {
	if (ctx.stopped || (kind === "retry" && (ctx.store || ctx.retry))) return;
	if (kind === "scan" && ctx.debounce) clearTimeout(ctx.debounce);
	const timer = setTimeout(
		() => {
			if (kind === "scan") ctx.debounce = null;
			else ctx.retry = null;
			if (!ctx.stopped) kind === "scan" ? void scanAndEmitPlans(ctx, true) : ensureWatching(ctx, true);
		},
		kind === "scan" ? ctx.debounceMs : ctx.retryMs,
	);
	timer.unref?.();
	if (kind === "scan") ctx.debounce = timer;
	else ctx.retry = timer;
}

function verifyStoreInode(ctx: WatcherCtx): void {
	const live = ctx.store ? statSafeStoreDir(ctx.opts.agentDir) : null;
	if (ctx.store && (!live || live.dir !== ctx.watched?.dir || live.key !== ctx.watched?.key)) {
		detachStore(ctx);
		ensureWatching(ctx, true);
	}
}

async function scanAndEmitPlans(ctx: WatcherCtx, emitChanges: boolean): Promise<void> {
	if (ctx.stopped || ctx.scanning) {
		if (!ctx.stopped && emitChanges) ctx.rescan = true;
		return;
	}
	ctx.scanning = true;
	try {
		verifyStoreInode(ctx);
		const result = await loadAllPlansChecked(ctx.opts.agentDir);
		if (ctx.stopped) return;
		if (!result.ok) {
			if (ctx.retries < MAX_TRANSIENT_RETRIES) {
				ctx.retries += 1;
				armTimer(ctx, "scan");
			}
			return;
		}
		ctx.retries = 0;
		const seenIds = new Set<string>();
		for (const plan of result.plans) {
			seenIds.add(plan.planId);
			const nextFp = fingerprintPlan(plan);
			const prevFp = ctx.lastFingerprints.get(plan.planId);
			ctx.lastFingerprints.set(plan.planId, nextFp);
			if (emitChanges && prevFp !== nextFp) {
				try {
					ctx.opts.emitEvent({ type: "researchPlan.updated", planId: plan.planId, plan });
				} catch {
					// Isolate subscriber errors so remaining plans still update.
				}
			}
		}
		for (const id of [...ctx.lastFingerprints.keys()]) if (!seenIds.has(id)) ctx.lastFingerprints.delete(id);
		ctx.baselineReady = true;
	} finally {
		ctx.scanning = false;
		if (!ctx.stopped && ctx.rescan) {
			ctx.rescan = false;
			void scanAndEmitPlans(ctx, true);
		}
	}
}

function attachStoreWatcher(ctx: WatcherCtx, emitInitial: boolean): boolean {
	const info = ctx.stopped ? null : statSafeStoreDir(ctx.opts.agentDir);
	if (!info) return false;
	if (ctx.store && ctx.watched?.dir === info.dir && ctx.watched.key === info.key) return true;
	detachStore(ctx);
	ctx.store = openDirWatcher(
		info.dir,
		(fn) => {
			if (ctx.stopped) return;
			if (fn === null || WATCHED_FILES.has(foldName(fn))) armTimer(ctx, "scan");
			else verifyStoreInode(ctx);
		},
		(w) => {
			if (ctx.store !== w) return;
			detachStore(ctx);
			ensureWatching(ctx, true);
		},
	);
	if (!ctx.store) return false;
	ctx.watched = info;
	ctx.parent = closeWatcher(ctx.parent);
	if (ctx.retry) clearTimeout(ctx.retry);
	ctx.retry = null;
	if (emitInitial || !ctx.baselineReady) void scanAndEmitPlans(ctx, emitInitial);
	return true;
}

function ensureWatching(ctx: WatcherCtx, emitOnAttach: boolean): void {
	if (ctx.stopped || attachStoreWatcher(ctx, emitOnAttach)) return;
	const baseDir = ctx.parent ? null : resolveSafeDir(ctx.opts.agentDir);
	if (baseDir) {
		ctx.parent = openDirWatcher(
			baseDir,
			(fn) => {
				if (!ctx.stopped && (fn === null || foldName(fn) === "pi-bots")) ensureWatching(ctx, true);
			},
			(w) => {
				if (ctx.parent !== w) return;
				ctx.parent = closeWatcher(w);
				armTimer(ctx, "retry");
			},
		);
	}
	if (!attachStoreWatcher(ctx, emitOnAttach)) armTimer(ctx, "retry");
}

export function createResearchPlansWatcher(opts: ResearchPlansWatcherOptions): ResearchPlansWatcher {
	const ctx: WatcherCtx = {
		opts,
		debounceMs: Math.max(10, opts.debounceMs ?? 150),
		retryMs: Math.max(25, opts.retryMs ?? 500),
		lastFingerprints: new Map<string, string>(),
		store: null,
		watched: null,
		parent: null,
		debounce: null,
		retry: null,
		stopped: false,
		scanning: false,
		rescan: false,
		baselineReady: false,
		retries: 0,
	};
	return {
		start() {
			if (!ctx.stopped && !ctx.store && !ctx.parent && !ctx.retry) ensureWatching(ctx, false);
		},
		stop() {
			ctx.stopped = true;
			ctx.rescan = false;
			if (ctx.debounce) clearTimeout(ctx.debounce);
			if (ctx.retry) clearTimeout(ctx.retry);
			ctx.debounce = ctx.retry = null;
			detachStore(ctx);
			ctx.parent = closeWatcher(ctx.parent);
			ctx.lastFingerprints.clear();
		},
	};
}
