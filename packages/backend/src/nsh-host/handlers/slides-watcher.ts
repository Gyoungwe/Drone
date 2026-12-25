import { type FSWatcher, lstatSync, watch } from "node:fs";
import { join, resolve } from "node:path";
import type { DroneEvent, SlideDeckUpdatedEvent } from "@gyoungwe/drone-contracts/nsh-protocol";

export interface SlidesWatcherOptions {
	readonly emitEvent: (event: DroneEvent) => void;
	readonly debounceMs?: number;
	readonly watchFn?: typeof watch;
}

export interface SlidesWatcher {
	watchDeck(deckId: string, deckDir: string): number;
	unwatch(deckId?: string): void;
	stop(): void;
	getRevision(deckId: string): number;
	activeDeckId(): string | null;
}

type UpdateReason = SlideDeckUpdatedEvent["reason"];

const SUBDIRS: ReadonlyArray<readonly [string, UpdateReason]> = [
	["svg_final", "slides"],
	["svg_output", "slides"],
	["notes", "notes"],
	["review", "review"],
];

function classifyRootChange(filename: string | null): UpdateReason {
	const name = (filename ?? "").toLowerCase();
	if (name.endsWith(".pptx")) return "pptx";
	if (name.endsWith(".svg") || name === "svg_final" || name === "svg_output") return "slides";
	if (name === "notes" || name.endsWith(".md") || name.endsWith(".txt")) return "notes";
	if (name === "review" || name.endsWith(".png")) return "review";
	return "meta";
}

function safeClose(w: FSWatcher): void {
	try {
		w.close();
	} catch {
		// Ignore already-closed watcher errors.
	}
}

const activeWatchers = new Set<SlidesWatcher>();

export function disposeAllSlidesWatchers(): void {
	for (const watcher of [...activeWatchers]) watcher.stop();
	activeWatchers.clear();
}

function tryWatchDir(
	watchFn: typeof watch,
	dir: string,
	onEvent: (fn: string | null) => void,
	onError: (w: FSWatcher) => void,
): FSWatcher | null {
	const st = lstatSync(dir, { throwIfNoEntry: false });
	if (!st || st.isSymbolicLink() || !st.isDirectory()) return null;
	try {
		const watcher = watchFn(dir, (_ev, fn) => onEvent(fn === null ? null : String(fn)));
		watcher.on("error", () => onError(watcher));
		watcher.unref?.();
		return watcher;
	} catch {
		return null;
	}
}

interface ActiveDeckWatch {
	readonly deckId: string;
	readonly deckDir: string;
	readonly watchers: FSWatcher[];
	timer: ReturnType<typeof setTimeout> | null;
	pendingReason: UpdateReason;
}

function attachDeckWatchers(
	watchFn: typeof watch,
	canonical: string,
	onChange: (reason: UpdateReason) => void,
	onError: (w: FSWatcher) => void,
): FSWatcher[] {
	const watchers: FSWatcher[] = [];
	const rootWatcher = tryWatchDir(watchFn, canonical, (fn) => onChange(classifyRootChange(fn)), onError);
	if (rootWatcher) watchers.push(rootWatcher);
	for (const [sub, reason] of SUBDIRS) {
		const subWatcher = tryWatchDir(watchFn, join(canonical, sub), () => onChange(reason), onError);
		if (subWatcher) watchers.push(subWatcher);
	}
	return watchers;
}

export function createSlidesWatcher(opts: SlidesWatcherOptions): SlidesWatcher {
	const watchFn = opts.watchFn ?? watch;
	const debounceMs = Math.max(10, opts.debounceMs ?? 180);
	const revisions = new Map<string, number>();
	let active: ActiveDeckWatch | null = null;

	const closeActive = () => {
		if (!active) return;
		if (active.timer) clearTimeout(active.timer);
		for (const w of active.watchers) safeClose(w);
		active = null;
	};

	const scheduleEmit = (deckId: string, reason: UpdateReason) => {
		if (!active || active.deckId !== deckId) return;
		active.pendingReason = reason;
		if (active.timer) clearTimeout(active.timer);
		const cur = active;
		cur.timer = setTimeout(() => {
			if (active !== cur) return;
			cur.timer = null;
			const nextRev = (revisions.get(deckId) ?? 0) + 1;
			revisions.set(deckId, nextRev);
			try {
				opts.emitEvent({
					type: "slide_deck_updated",
					deckId,
					reason: cur.pendingReason,
					revision: nextRev,
					updatedAt: Date.now(),
				});
			} catch {
				// Isolate subscriber errors so watcher state remains consistent.
			}
		}, debounceMs);
		cur.timer.unref?.();
	};

	const api: SlidesWatcher = {
		watchDeck(deckId: string, deckDir: string): number {
			const canonical = resolve(deckDir);
			const rev = revisions.get(deckId) ?? 1;
			revisions.set(deckId, rev);
			if (active?.deckId === deckId && active.deckDir === canonical) return rev;
			closeActive();
			const onErr = (w: FSWatcher) => {
				if (active?.deckId === deckId) safeClose(w);
			};
			const watchers = attachDeckWatchers(watchFn, canonical, (r) => scheduleEmit(deckId, r), onErr);
			active = { deckId, deckDir: canonical, watchers, timer: null, pendingReason: "meta" };
			return rev;
		},
		unwatch: (deckId?: string) => {
			if (active && (!deckId || active.deckId === deckId)) closeActive();
		},
		stop: () => {
			closeActive();
			activeWatchers.delete(api);
		},
		getRevision: (deckId: string) => revisions.get(deckId) ?? 1,
		activeDeckId: () => active?.deckId ?? null,
	};
	activeWatchers.add(api);
	return api;
}
