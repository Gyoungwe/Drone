import { randomBytes } from "node:crypto";
import {
	closeSync,
	existsSync,
	fsyncSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeSync,
} from "node:fs";
import { join } from "node:path";
import {
	ACTIVE_STATE_FILENAME,
	type ActiveCoreState,
	CORE_SLOTS_DIR_NAME,
	CORE_UPDATE_SCHEMA_VERSION,
	MANIFEST_FILENAME,
	MANIFEST_SIG_FILENAME,
	MAX_TRIAL_ATTEMPTS,
	type SlotPointer,
	semverGte,
} from "./types";
import { verifySignedManifest, verifySlotFiles } from "./verifier";

const SAFE_SLOT_ID_RE = /^[A-Za-z0-9._-]+$/;

export interface SelectBootSlotOptions {
	readonly shellVersion: string;
	readonly shellAbi: string;
	readonly safeMode?: boolean;
	readonly env?: NodeJS.ProcessEnv;
	readonly publicKeys?: Readonly<Record<string, string>>;
	readonly nowMs?: number;
	readonly builtinExtensionPackageRoots?: readonly string[];
}

export type BootSelection =
	| { readonly source: "builtin"; readonly reason: string }
	| {
			readonly source: "hot-slot";
			readonly slot: SlotPointer;
			readonly slotDir: string;
			readonly mainEntry: string;
			readonly preloadDir: string;
			readonly rendererDir: string;
			readonly extensionPackageRoots: readonly string[];
			readonly piPackageDir?: string;
	  };

export function emptyActiveCoreState(shellVersion = "0.0.0"): ActiveCoreState {
	return {
		schemaVersion: CORE_UPDATE_SCHEMA_VERSION,
		highWaterSeq: 0,
		shellVersionAtInstall: shellVersion,
		current: null,
		lastKnownGood: null,
		quarantined: [],
	};
}

function parseSlotPointer(raw: unknown): SlotPointer | null {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
	const s = raw as Record<string, unknown>;
	if (typeof s.slotId !== "string" || !SAFE_SLOT_ID_RE.test(s.slotId)) return null;
	if (typeof s.version !== "string" || !s.version.trim()) return null;
	if (typeof s.seq !== "number" || !Number.isSafeInteger(s.seq) || s.seq <= 0) return null;
	if (typeof s.shellAbi !== "string" || !s.shellAbi.trim()) return null;
	if (s.status !== "trial" && s.status !== "confirmed") return null;
	if (typeof s.trialAttempts !== "number" || !Number.isSafeInteger(s.trialAttempts) || s.trialAttempts < 0) {
		return null;
	}
	return {
		slotId: s.slotId,
		version: s.version,
		seq: s.seq,
		shellAbi: s.shellAbi,
		status: s.status,
		trialAttempts: s.trialAttempts,
	};
}

/** Reads `<baseDir>/active.json`; missing or corrupted JSON safely falls back to an empty state. */
export function readActiveCoreState(baseDir: string, fallbackShellVersion = "0.0.0"): ActiveCoreState {
	const filePath = join(baseDir, ACTIVE_STATE_FILENAME);
	if (!existsSync(filePath)) return emptyActiveCoreState(fallbackShellVersion);
	try {
		const raw = JSON.parse(readFileSync(filePath, "utf8")) as Record<string, unknown>;
		if (!raw || typeof raw !== "object" || raw.schemaVersion !== CORE_UPDATE_SCHEMA_VERSION) {
			return emptyActiveCoreState(fallbackShellVersion);
		}
		const highWaterSeq =
			typeof raw.highWaterSeq === "number" && Number.isSafeInteger(raw.highWaterSeq) && raw.highWaterSeq >= 0
				? raw.highWaterSeq
				: 0;
		const shellVersionAtInstall =
			typeof raw.shellVersionAtInstall === "string" && raw.shellVersionAtInstall.trim()
				? raw.shellVersionAtInstall
				: fallbackShellVersion;
		const quarantined = Array.isArray(raw.quarantined)
			? raw.quarantined.filter((v): v is string => typeof v === "string" && v.length > 0)
			: [];
		return {
			schemaVersion: CORE_UPDATE_SCHEMA_VERSION,
			highWaterSeq,
			shellVersionAtInstall,
			current: parseSlotPointer(raw.current),
			lastKnownGood: parseSlotPointer(raw.lastKnownGood),
			quarantined: [...new Set(quarantined)],
		};
	} catch {
		return emptyActiveCoreState(fallbackShellVersion);
	}
}

/** Atomically persists `active.json` via `.tmp` + `fsync` + `renameSync`. */
export function writeActiveCoreStateAtomic(baseDir: string, state: ActiveCoreState): void {
	mkdirSync(baseDir, { recursive: true, mode: 0o700 });
	const target = join(baseDir, ACTIVE_STATE_FILENAME);
	const tmp = join(baseDir, `${ACTIVE_STATE_FILENAME}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`);
	const payload = Buffer.from(`${JSON.stringify(state, null, 2)}\n`, "utf8");
	const fd = openSync(tmp, "w", 0o600);
	try {
		writeSync(fd, payload);
		fsyncSync(fd);
	} finally {
		closeSync(fd);
	}
	renameSync(tmp, target);
}

function withQuarantined(list: readonly string[], slotId: string): readonly string[] {
	return list.includes(slotId) ? list : [...list, slotId];
}

/** Registers a newly staged verified slot as `trial` while keeping any prior `confirmed` slot as `lastKnownGood`. */
export function activateStagedSlotAsTrial(
	baseDir: string,
	slot: {
		readonly slotId: string;
		readonly version: string;
		readonly seq: number;
		readonly shellAbi: string;
	},
	shellVersion: string,
): ActiveCoreState {
	const prev = readActiveCoreState(baseDir, shellVersion);
	const lastKnownGood =
		prev.current?.status === "confirmed" && prev.current.slotId !== slot.slotId
			? prev.current
			: prev.lastKnownGood;
	const next: ActiveCoreState = {
		schemaVersion: CORE_UPDATE_SCHEMA_VERSION,
		highWaterSeq: Math.max(prev.highWaterSeq, slot.seq),
		shellVersionAtInstall: shellVersion,
		current: {
			slotId: slot.slotId,
			version: slot.version,
			seq: slot.seq,
			shellAbi: slot.shellAbi,
			status: "trial",
			trialAttempts: 0,
		},
		lastKnownGood,
		quarantined: prev.quarantined.filter((id) => id !== slot.slotId),
	};
	writeActiveCoreStateAtomic(baseDir, next);
	return next;
}

function validateSlotOnDisk(
	baseDir: string,
	slot: SlotPointer,
	opts: SelectBootSlotOptions,
	quarantined: readonly string[],
	highWaterSeq: number,
): { readonly ok: true; readonly slotDir: string } | { readonly ok: false; readonly reason: string } {
	if (slot.shellAbi !== opts.shellAbi) return { ok: false, reason: "shellAbi mismatch" };
	if (quarantined.includes(slot.slotId) || quarantined.includes(slot.version)) {
		return { ok: false, reason: "slot quarantined" };
	}
	const slotDir = join(baseDir, CORE_SLOTS_DIR_NAME, slot.slotId);
	const manifestPath = join(slotDir, MANIFEST_FILENAME);
	const sigPath = join(slotDir, MANIFEST_SIG_FILENAME);
	if (!existsSync(slotDir) || !existsSync(manifestPath) || !existsSync(sigPath)) {
		return { ok: false, reason: "slot directory or manifest missing" };
	}
	const rawManifest = readFileSync(manifestPath);
	const sig = readFileSync(sigPath, "utf8");
	const verified = verifySignedManifest(rawManifest, sig, {
		currentShellAbi: opts.shellAbi,
		shellVersion: opts.shellVersion,
		highWaterSeq: Math.min(highWaterSeq, slot.seq),
		quarantined,
		publicKeys: opts.publicKeys,
		nowMs: opts.nowMs,
		allowEqualSeq: true,
	});
	if (!verified.ok) return verified;
	if (verified.slotId !== slot.slotId || verified.manifest.version !== slot.version) {
		return { ok: false, reason: "slot manifest identity mismatch" };
	}
	const filesOk = verifySlotFiles(slotDir, verified.manifest.files);
	if (!filesOk.ok) return filesOk;
	return { ok: true, slotDir };
}

function buildHotSlotSelection(
	slot: SlotPointer,
	slotDir: string,
	builtinExtensionPackageRoots: readonly string[],
): BootSelection {
	const slotExtRoots = [
		join(slotDir, "extensions", "node_modules"),
		join(slotDir, "extension-packages", "node_modules"),
		join(slotDir, "harness-package", "node_modules"),
	].filter((dir) => existsSync(dir));
	const piDir = join(slotDir, "pi-package");
	return {
		source: "hot-slot",
		slot,
		slotDir,
		mainEntry: join(slotDir, "main", "core.js"),
		preloadDir: join(slotDir, "preload"),
		rendererDir: join(slotDir, "renderer"),
		extensionPackageRoots: slotExtRoots.length > 0 ? slotExtRoots : builtinExtensionPackageRoots,
		...(existsSync(piDir) ? { piPackageDir: piDir } : {}),
	};
}

function tryFallbackToLastKnownGood(
	baseDir: string,
	state: ActiveCoreState,
	opts: SelectBootSlotOptions,
	fallbackReason: string,
): BootSelection {
	const lkg = state.lastKnownGood;
	if (lkg && !semverGte(opts.shellVersion, lkg.version)) {
		const check = validateSlotOnDisk(baseDir, lkg, opts, state.quarantined, state.highWaterSeq);
		if (check.ok) {
			const promoted: SlotPointer = { ...lkg, status: "confirmed", trialAttempts: 0 };
			writeActiveCoreStateAtomic(baseDir, { ...state, current: promoted });
			return buildHotSlotSelection(promoted, check.slotDir, opts.builtinExtensionPackageRoots ?? []);
		}
	}
	writeActiveCoreStateAtomic(baseDir, { ...state, current: null });
	return { source: "builtin", reason: fallbackReason };
}

/**
 * Selects which core bundle to boot:
 * - Respects `--safe-mode` / `DRONE_DISABLE_HOT_UPDATES=1` escape hatch.
 * - Auto-resets stale hot-update slots when the user installs a shell DMG/EXE with `shellVersion >= slot.version`.
 * - Atomically increments `trialAttempts` BEFORE returning a `trial` slot so native crashes auto-rollback next boot.
 * - Automatically quarantines failed trial slots (`trialAttempts >= 2` or corrupted/incompatible) and falls back.
 */
export function selectBootSlot(baseDir: string, opts: SelectBootSlotOptions): BootSelection {
	const env = opts.env ?? process.env;
	if (opts.safeMode || env.DRONE_DISABLE_HOT_UPDATES === "1") {
		return { source: "builtin", reason: "safe-mode" };
	}
	const state = readActiveCoreState(baseDir, opts.shellVersion);
	if (!state.current) return { source: "builtin", reason: "no-active-slot" };

	if (semverGte(opts.shellVersion, state.current.version)) {
		const keepLkg = state.lastKnownGood && !semverGte(opts.shellVersion, state.lastKnownGood.version);
		const resetState: ActiveCoreState = {
			...state,
			shellVersionAtInstall: opts.shellVersion,
			current: null,
			lastKnownGood: keepLkg ? state.lastKnownGood : null,
		};
		writeActiveCoreStateAtomic(baseDir, resetState);
		garbageCollectSlots(baseDir, resetState);
		return { source: "builtin", reason: "shell-upgraded" };
	}

	const current = state.current;
	if (current.status === "trial" && current.trialAttempts >= MAX_TRIAL_ATTEMPTS) {
		const quarantined = withQuarantined(state.quarantined, current.slotId);
		return tryFallbackToLastKnownGood(baseDir, { ...state, quarantined }, opts, "trial-attempts-exhausted");
	}

	const check = validateSlotOnDisk(baseDir, current, opts, state.quarantined, state.highWaterSeq);
	if (!check.ok) {
		const quarantined =
			current.status === "trial" ? withQuarantined(state.quarantined, current.slotId) : state.quarantined;
		return tryFallbackToLastKnownGood(baseDir, { ...state, quarantined }, opts, check.reason);
	}

	if (current.status === "trial") {
		const updated: SlotPointer = { ...current, trialAttempts: current.trialAttempts + 1 };
		writeActiveCoreStateAtomic(baseDir, { ...state, current: updated });
		return buildHotSlotSelection(updated, check.slotDir, opts.builtinExtensionPackageRoots ?? []);
	}
	return buildHotSlotSelection(current, check.slotDir, opts.builtinExtensionPackageRoots ?? []);
}

/** Promotes an active `trial` slot to `confirmed` and garbage-collects stale slot directories. */
export function confirmActiveSlotHealthy(baseDir: string, slotId: string): ActiveCoreState {
	const state = readActiveCoreState(baseDir);
	if (state.current?.slotId !== slotId) return state;
	const confirmed: SlotPointer = { ...state.current, status: "confirmed", trialAttempts: 0 };
	const next: ActiveCoreState = {
		...state,
		highWaterSeq: Math.max(state.highWaterSeq, confirmed.seq),
		current: confirmed,
	};
	writeActiveCoreStateAtomic(baseDir, next);
	garbageCollectSlots(baseDir, next);
	return next;
}

/** Quarantines a failing trial slot and switches `current` back to `lastKnownGood` or `null` (builtin). */
export function rollbackTrialSlot(baseDir: string, slotId: string, _reason: string): ActiveCoreState {
	const state = readActiveCoreState(baseDir);
	const quarantined = withQuarantined(state.quarantined, slotId);
	const lkg =
		state.lastKnownGood &&
		state.lastKnownGood.slotId !== slotId &&
		!quarantined.includes(state.lastKnownGood.slotId)
			? state.lastKnownGood
			: null;
	const nextCurrent = state.current?.slotId === slotId ? lkg : state.current;
	const next: ActiveCoreState = {
		...state,
		current: nextCurrent,
		lastKnownGood: lkg,
		quarantined,
	};
	writeActiveCoreStateAtomic(baseDir, next);
	return next;
}

function garbageCollectSlots(baseDir: string, state: ActiveCoreState): void {
	const slotsDir = join(baseDir, CORE_SLOTS_DIR_NAME);
	if (!existsSync(slotsDir)) return;
	const keep = new Set<string>();
	if (state.current) keep.add(state.current.slotId);
	if (state.lastKnownGood) keep.add(state.lastKnownGood.slotId);
	for (const entry of readdirSync(slotsDir)) {
		if (!keep.has(entry)) {
			rmSync(join(slotsDir, entry), { recursive: true, force: true });
		}
	}
}
