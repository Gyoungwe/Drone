import { type FSWatcher, lstatSync, watch } from "node:fs";
import { join, resolve } from "node:path";
import type { DroneEvent, SlideDeckUpdatedEvent } from "@gyoungwe/drone-contracts/nsh-protocol";

export interface SlidesWatcherOptions {
	readonly emitEvent: (event: DroneEvent) => void;
	readonly debounceMs?: number;
	readonly watchFn?: typeof watch;
	readonly onExternalChange?: (
		deckId: string,
		deckDir: string,
		reason: SlideDeckUpdatedEvent["reason"],
	) => void | Promise<void>;
}

export interface SlidesWatcher {
	watchDeck(deckId: string, deckDir: string): number;
	unwatch(deckId?: string): void;
	stop(): void;
	getRevision(deckId: string): number;
	bumpRevision(deckId: string, reason: SlideDeckUpdatedEvent["reason"]): number;
	activeDeckId(): string | null;
}

type UpdateReason = SlideDeckUpdatedEvent["reason"];

const SUBDIRS: ReadonlyArray<readonly [string, UpdateReason]> = [
	["svg_final", "slides"],
	["svg_output", "slides"],
	["notes", "notes"],
	["review", "review"],
	["exports", "pptx"],
];

export function shouldIgnoreSlideWatchFilename(filename: string | null): boolean {
	if (!filename) return false;
	const parts = filename.replaceAll("\\", "/").split("/").filter(Boolean);
	if (parts.length === 0) return false;
	if (parts.some((p) => p === ".drone-history" || p.startsWith("."))) return true;
	const leaf = parts.at(-1)?.toLowerCase() ?? "";
	return leaf.includes(".tmp") || leaf.endsWith(".part") || leaf.endsWith("~") || leaf.endsWith(".swp");
}

export function classifyRootChange(filename: string | null): UpdateReason | null {
	if (shouldIgnoreSlideWatchFilename(filename)) return null;
	const name = (filename ?? "").toLowerCase();
	if (name === "exports" || name.endsWith(".pptx")) return "pptx";
	if (name.endsWith(".svg") || name === "svg_final" || name === "svg_output") return "slides";
	if (name === "notes" || name.endsWith(".md") || name.endsWith(".txt")) return "notes";
	if (name === "review" || name.endsWith(".png")) return "review";
	return "meta";
}

function safeClose(w: FSWatcher | null | undefined): void {
	try {
		w?.close();
	} catch {
		// Ignore already-closed watcher errors.
	}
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
	rootWatcher: FSWatcher | null;
	readonly subWatchers: Map<string, FSWatcher>;
	timer: ReturnType<typeof setTimeout> | null;
	pendingReason: UpdateReason;
}

function syncSubdirWatchers(
	watchFn: typeof watch,
	cur: ActiveDeckWatch,
	onChange: (reason: UpdateReason) => void,
): void {
	for (const [sub, reason] of SUBDIRS) {
		if (cur.subWatchers.has(sub)) continue;
		const subWatcher = tryWatchDir(
			watchFn,
			join(cur.deckDir, sub),
			(fn) => {
				if (!shouldIgnoreSlideWatchFilename(fn)) onChange(reason);
			},
			(w) => {
				if (cur.subWatchers.get(sub) === w) {
					cur.subWatchers.delete(sub);
					safeClose(w);
				}
			},
		);
		if (subWatcher) cur.subWatchers.set(sub, subWatcher);
	}
}

function closeWatchState(cur: ActiveDeckWatch | null): null {
	if (!cur) return null;
	if (cur.timer) clearTimeout(cur.timer);
	safeClose(cur.rootWatcher);
	for (const w of cur.subWatchers.values()) safeClose(w);
	cur.subWatchers.clear();
	return null;
}

function openDeckWatch(
	watchFn: typeof watch,
	deckId: string,
	canonical: string,
	isActive: (cur: ActiveDeckWatch) => boolean,
	onChange: (reason: UpdateReason) => void,
): ActiveDeckWatch {
	const cur: ActiveDeckWatch = {
		deckId,
		deckDir: canonical,
		rootWatcher: null,
		subWatchers: new Map(),
		timer: null,
		pendingReason: "meta",
	};
	cur.rootWatcher = tryWatchDir(
		watchFn,
		canonical,
		(fn) => {
			if (isActive(cur)) syncSubdirWatchers(watchFn, cur, onChange);
			const classified = classifyRootChange(fn);
			if (classified) onChange(classified);
		},
		(w) => {
			if (cur.rootWatcher === w) {
				cur.rootWatcher = null;
				safeClose(w);
			}
		},
	);
	syncSubdirWatchers(watchFn, cur, onChange);
	return cur;
}

function emitDeckUpdatedSafe(
	emitEvent: (event: DroneEvent) => void,
	deckId: string,
	reason: UpdateReason,
	revision: number,
): void {
	try {
		emitEvent({ type: "slide_deck_updated", deckId, reason, revision, updatedAt: Date.now() });
	} catch {
		// Isolate subscriber errors so watcher state remains consistent.
	}
}

export function createSlidesWatcher(opts: SlidesWatcherOptions): SlidesWatcher {
	const watchFn = opts.watchFn ?? watch;
	const debounceMs = Math.max(10, opts.debounceMs ?? 180);
	const revisions = new Map<string, number>();
	let active: ActiveDeckWatch | null = null;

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
			const pending = cur.pendingReason;
			const done = () => emitDeckUpdatedSafe(opts.emitEvent, deckId, pending, nextRev);
			if (opts.onExternalChange) {
				Promise.resolve(opts.onExternalChange(deckId, cur.deckDir, pending))
					.catch(() => undefined)
					.finally(done);
			} else {
				done();
			}
		}, debounceMs);
		cur.timer.unref?.();
	};

	return {
		watchDeck(deckId: string, deckDir: string): number {
			const canonical = resolve(deckDir);
			const rev = revisions.get(deckId) ?? 1;
			revisions.set(deckId, rev);
			if (active?.deckId === deckId && active.deckDir === canonical) {
				syncSubdirWatchers(watchFn, active, (r) => scheduleEmit(deckId, r));
				return rev;
			}
			active = closeWatchState(active);
			active = openDeckWatch(
				watchFn,
				deckId,
				canonical,
				(c) => active === c,
				(r) => scheduleEmit(deckId, r),
			);
			return rev;
		},
		unwatch: (deckId?: string) => {
			if (active && (!deckId || active.deckId === deckId)) active = closeWatchState(active);
		},
		stop: () => {
			active = closeWatchState(active);
		},
		getRevision: (deckId: string) => revisions.get(deckId) ?? 1,
		bumpRevision(deckId: string, reason: UpdateReason): number {
			const nextRev = (revisions.get(deckId) ?? 0) + 1;
			revisions.set(deckId, nextRev);
			emitDeckUpdatedSafe(opts.emitEvent, deckId, reason, nextRev);
			return nextRev;
		},
		activeDeckId: () => active?.deckId ?? null,
	};
}
