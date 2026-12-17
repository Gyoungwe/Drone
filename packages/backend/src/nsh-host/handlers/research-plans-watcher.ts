import { createHash } from "node:crypto";
import { type FSWatcher, watch } from "node:fs";
import type { DroneEvent } from "../types";
import { loadAllPlans, resolveSafeDir, resolveSafeStoreDir } from "./research-plans";

const WATCHED_FILES = new Set(["plans.sqlite", "plans.sqlite-wal", "plans-ledger.json"]);
const DEFAULT_DEBOUNCE_MS = 150;

export interface ResearchPlansWatcherOptions {
	readonly agentDir: string;
	readonly emitEvent: (event: DroneEvent) => void;
	readonly debounceMs?: number;
}

export interface ResearchPlansWatcher {
	start(): void;
	stop(): void;
}

interface WatcherState {
	storeWatcher: FSWatcher | null;
	parentWatcher: FSWatcher | null;
	debounceTimer: ReturnType<typeof setTimeout> | null;
	stopped: boolean;
	scanning: boolean;
	rescanQueued: boolean;
	baselineReady: boolean;
}

function fingerprintPlan(plan: unknown): string {
	return createHash("sha256").update(JSON.stringify(plan)).digest("hex");
}

function safeCloseWatcher(watcher: FSWatcher | null): null {
	if (!watcher) return null;
	try {
		watcher.close();
	} catch {
		// Ignore close errors on already-closed watchers.
	}
	return null;
}

function openDirWatcher(
	dir: string,
	onChange: (filename: string | null) => void,
	onError: (watcher: FSWatcher) => void,
): FSWatcher | null {
	try {
		const watcher = watch(dir, (_eventType, filename) => {
			onChange(filename === null ? null : String(filename));
		});
		watcher.on("error", () => onError(watcher));
		watcher.unref?.();
		return watcher;
	} catch {
		return null;
	}
}

async function scanAndEmitPlans(
	opts: ResearchPlansWatcherOptions,
	state: WatcherState,
	lastFingerprints: Map<string, string>,
	emitChanges: boolean,
): Promise<void> {
	if (state.stopped) return;
	if (state.scanning) {
		if (emitChanges) state.rescanQueued = true;
		return;
	}
	state.scanning = true;
	try {
		const plans = await loadAllPlans(opts.agentDir);
		if (state.stopped) return;
		const seenIds = new Set<string>();
		for (const plan of plans) {
			seenIds.add(plan.planId);
			const nextFp = fingerprintPlan(plan);
			const prevFp = lastFingerprints.get(plan.planId);
			lastFingerprints.set(plan.planId, nextFp);
			if (emitChanges && prevFp !== nextFp) {
				opts.emitEvent({ type: "researchPlan.updated", planId: plan.planId, plan });
			}
		}
		for (const existingId of [...lastFingerprints.keys()]) {
			if (!seenIds.has(existingId)) lastFingerprints.delete(existingId);
		}
		state.baselineReady = true;
	} catch {
		// Ignore transient ledger read errors during concurrent writes.
	} finally {
		state.scanning = false;
		if (!state.stopped && state.rescanQueued) {
			state.rescanQueued = false;
			void scanAndEmitPlans(opts, state, lastFingerprints, true);
		}
	}
}

function attachStoreWatcher(
	opts: ResearchPlansWatcherOptions,
	state: WatcherState,
	lastFingerprints: Map<string, string>,
	scheduleScan: () => void,
	emitInitial: boolean,
): boolean {
	if (state.stopped || state.storeWatcher) return Boolean(state.storeWatcher);
	const storeDir = resolveSafeStoreDir(opts.agentDir);
	if (!storeDir) return false;
	state.storeWatcher = openDirWatcher(
		storeDir,
		(filename) => {
			if (state.stopped) return;
			if (filename !== null && !WATCHED_FILES.has(filename)) return;
			scheduleScan();
		},
		(w) => {
			if (state.storeWatcher === w) state.storeWatcher = safeCloseWatcher(w);
		},
	);
	if (!state.storeWatcher) return false;
	state.parentWatcher = safeCloseWatcher(state.parentWatcher);
	if (emitInitial || !state.baselineReady) void scanAndEmitPlans(opts, state, lastFingerprints, emitInitial);
	return true;
}

export function createResearchPlansWatcher(opts: ResearchPlansWatcherOptions): ResearchPlansWatcher {
	const debounceMs = Math.max(10, opts.debounceMs ?? DEFAULT_DEBOUNCE_MS);
	const lastFingerprints = new Map<string, string>();
	const state: WatcherState = {
		storeWatcher: null,
		parentWatcher: null,
		debounceTimer: null,
		stopped: false,
		scanning: false,
		rescanQueued: false,
		baselineReady: false,
	};

	const scheduleScan = (): void => {
		if (state.stopped) return;
		if (state.debounceTimer) clearTimeout(state.debounceTimer);
		state.debounceTimer = setTimeout(() => {
			state.debounceTimer = null;
			if (!state.stopped) void scanAndEmitPlans(opts, state, lastFingerprints, true);
		}, debounceMs);
		state.debounceTimer.unref?.();
	};

	const attachParentWatcher = (): void => {
		if (state.stopped || state.storeWatcher || state.parentWatcher) return;
		const baseDir = resolveSafeDir(opts.agentDir);
		if (!baseDir) return;
		state.parentWatcher = openDirWatcher(
			baseDir,
			(filename) => {
				if (state.stopped || (filename !== null && filename !== "pi-bots")) return;
				attachStoreWatcher(opts, state, lastFingerprints, scheduleScan, true);
			},
			(w) => {
				if (state.parentWatcher === w) state.parentWatcher = safeCloseWatcher(w);
			},
		);
	};

	return {
		start(): void {
			if (state.stopped || state.storeWatcher || state.parentWatcher) return;
			if (!attachStoreWatcher(opts, state, lastFingerprints, scheduleScan, false)) attachParentWatcher();
		},
		stop(): void {
			state.stopped = true;
			state.rescanQueued = false;
			if (state.debounceTimer) clearTimeout(state.debounceTimer);
			state.debounceTimer = null;
			state.storeWatcher = safeCloseWatcher(state.storeWatcher);
			state.parentWatcher = safeCloseWatcher(state.parentWatcher);
			lastFingerprints.clear();
		},
	};
}
