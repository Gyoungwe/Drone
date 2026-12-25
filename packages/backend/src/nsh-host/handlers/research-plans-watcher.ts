import { createHash } from "node:crypto";
import { type FSWatcher, lstatSync, watch } from "node:fs";
import { join } from "node:path";
import type { DroneEvent } from "../types";
import { loadAllPlansChecked, resolveSafeDir, resolveSafeStoreDir } from "./research-plans";

const WATCHED_FILES = new Set([
	"plans.sqlite",
	"plans.sqlite-wal",
	"plans.sqlite-shm",
	"plans.sqlite-journal",
	"plans-ledger.json",
]);
const DIRECT_FILE_WATCHES = ["plans.sqlite", "plans.sqlite-wal"] as const;
const MAX_TRANSIENT_RETRIES = 3;

export interface ResearchPlansWatcherOptions {
	readonly agentDir: string;
	readonly emitEvent: (event: DroneEvent) => void;
	readonly debounceMs?: number;
	readonly retryMs?: number;
	readonly pollMs?: number;
	readonly watchFn?: typeof watch;
}
export interface ResearchPlansWatcher {
	start(): void;
	stop(): void;
}

interface WatcherCtx {
	readonly opts: ResearchPlansWatcherOptions;
	readonly watchFn: typeof watch;
	readonly debounceMs: number;
	readonly retryMs: number;
	readonly pollMs: number;
	readonly lastFingerprints: Map<string, string>;
	readonly fileWatchers: Map<string, FSWatcher>;
	store: FSWatcher | null;
	watched: { dir: string; key: string } | null;
	parent: FSWatcher | null;
	debounce: ReturnType<typeof setTimeout> | null;
	retry: ReturnType<typeof setTimeout> | null;
	poll: ReturnType<typeof setInterval> | null;
	lastStatSig: string | null;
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
	watchFn: typeof watch,
	dir: string,
	onChange: (filename: string | null) => void,
	onError: (watcher: FSWatcher) => void,
): FSWatcher | null {
	try {
		const watcher = watchFn(dir, (_ev, fn) => onChange(fn === null ? null : String(fn)));
		watcher.on("error", () => onError(watcher));
		watcher.unref?.();
		return watcher;
	} catch {
		return null;
	}
}

function computeStoreStatSignature(dir: string): string {
	const parts: string[] = [];
	for (const name of WATCHED_FILES) {
		const st = lstatSync(join(dir, name), { bigint: true, throwIfNoEntry: false });
		if (st && !st.isSymbolicLink() && st.isFile()) {
			parts.push(`${name}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`);
		}
	}
	return parts.join("|");
}

function closeFileWatchers(ctx: WatcherCtx): void {
	for (const watcher of ctx.fileWatchers.values()) closeWatcher(watcher);
	ctx.fileWatchers.clear();
}

function syncDirectFileWatchers(ctx: WatcherCtx, dir: string): void {
	for (const name of DIRECT_FILE_WATCHES) {
		const filePath = join(dir, name);
		const st = lstatSync(filePath, { throwIfNoEntry: false });
		const validFile = Boolean(st && !st.isSymbolicLink() && st.isFile());
		if (!validFile) {
			const existing = ctx.fileWatchers.get(name);
			if (existing) {
				closeWatcher(existing);
				ctx.fileWatchers.delete(name);
			}
			continue;
		}
		if (ctx.fileWatchers.has(name)) continue;
		const watcher = openDirWatcher(
			ctx.watchFn,
			filePath,
			() => {
				if (!ctx.stopped) armTimer(ctx, "scan");
			},
			(w) => {
				if (ctx.fileWatchers.get(name) === w) {
					closeWatcher(w);
					ctx.fileWatchers.delete(name);
				}
			},
		);
		if (watcher) ctx.fileWatchers.set(name, watcher);
	}
}

function detachStore(ctx: WatcherCtx): void {
	ctx.store = closeWatcher(ctx.store);
	closeFileWatchers(ctx);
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
		const live = statSafeStoreDir(ctx.opts.agentDir);
		ctx.lastStatSig = live ? computeStoreStatSignature(live.dir) : null;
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
		ctx.watchFn,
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
	syncDirectFileWatchers(ctx, info.dir);
	ctx.parent = closeWatcher(ctx.parent);
	if (ctx.retry) clearTimeout(ctx.retry);
	ctx.retry = null;
	if (emitInitial || !ctx.baselineReady) void scanAndEmitPlans(ctx, emitInitial);
	return true;
}

function pollStoreChanges(ctx: WatcherCtx): void {
	if (ctx.stopped || ctx.scanning) return;
	verifyStoreInode(ctx);
	const info = statSafeStoreDir(ctx.opts.agentDir);
	if (!info) {
		ctx.lastStatSig = null;
		return;
	}
	if (!ctx.store) {
		ensureWatching(ctx, true);
		return;
	}
	syncDirectFileWatchers(ctx, info.dir);
	const nextSig = computeStoreStatSignature(info.dir);
	if (nextSig === ctx.lastStatSig) return;
	void scanAndEmitPlans(ctx, true);
}

function ensureWatching(ctx: WatcherCtx, emitOnAttach: boolean): void {
	if (ctx.stopped || attachStoreWatcher(ctx, emitOnAttach)) return;
	const baseDir = ctx.parent ? null : resolveSafeDir(ctx.opts.agentDir);
	if (baseDir) {
		ctx.parent = openDirWatcher(
			ctx.watchFn,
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
		watchFn: opts.watchFn ?? watch,
		debounceMs: Math.max(10, opts.debounceMs ?? 150),
		retryMs: Math.max(25, opts.retryMs ?? 500),
		pollMs: Math.max(25, opts.pollMs ?? 1000),
		lastFingerprints: new Map<string, string>(),
		fileWatchers: new Map<string, FSWatcher>(),
		store: null,
		watched: null,
		parent: null,
		debounce: null,
		retry: null,
		poll: null,
		lastStatSig: null,
		stopped: false,
		scanning: false,
		rescan: false,
		baselineReady: false,
		retries: 0,
	};
	return {
		start() {
			if (ctx.stopped) return;
			if (!ctx.store && !ctx.parent && !ctx.retry) ensureWatching(ctx, false);
			if (!ctx.poll) {
				ctx.poll = setInterval(() => pollStoreChanges(ctx), ctx.pollMs);
				ctx.poll.unref?.();
			}
		},
		stop() {
			ctx.stopped = true;
			ctx.rescan = false;
			if (ctx.debounce) clearTimeout(ctx.debounce);
			if (ctx.retry) clearTimeout(ctx.retry);
			if (ctx.poll) clearInterval(ctx.poll);
			ctx.debounce = ctx.retry = ctx.poll = null;
			ctx.lastStatSig = null;
			detachStore(ctx);
			ctx.parent = closeWatcher(ctx.parent);
			ctx.lastFingerprints.clear();
		},
	};
}
