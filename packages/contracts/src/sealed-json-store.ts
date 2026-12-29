import { createHash } from "node:crypto";
import {
	closeSync,
	constants,
	fstatSync,
	lstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
} from "node:fs";
import { join } from "node:path";
import { atomicWriteFileSync } from "./atomic-write.ts";
import { assertNoForbiddenKeys } from "./guards/harness-text-guard.ts";

export const MAX_SEALED_FILE_BYTES = 2_000_000;
export const MAX_HISTORY_SNAPSHOTS = 20;
export const HISTORY_FILE_RE = /^\d{13}-[a-f0-9]{64}\.json$/;
export const DRONE_SAFE_MODE_ENV = "DRONE_SAFE_MODE";

export type SealedLayerStatus = "ok" | "missing" | "tampered";
export interface SealedHistoryEntry<TScope extends string = string> {
	readonly id: string;
	readonly scope: TScope;
	readonly timestamp: string;
	readonly summary: string;
}
export interface SealedJsonLayerPaths {
	readonly dir: string;
	readonly file: string;
	readonly sealFile: string;
	readonly historyDir: string;
	readonly parentDirs?: readonly string[];
}
export interface SealedJsonLoadResult<T> {
	readonly status: SealedLayerStatus;
	readonly value: T;
	readonly reason?: string;
}
export interface SealedJsonLayerOptions<T> {
	readonly paths: SealedJsonLayerPaths;
	readonly validate: (raw: unknown) => T;
	readonly emptyValue: () => T;
	readonly extraDigestParts?: () => unknown;
	readonly hasExtraArtifacts?: () => boolean;
	readonly beforeWrite?: (value: T) => void;
	readonly label?: string;
	readonly maxBytes?: number;
	readonly maxHistory?: number;
}
export interface SealedJsonLayerHandle<T> {
	load(): SealedJsonLoadResult<T>;
	list<TScope extends string>(scope: TScope): { entries: SealedHistoryEntry<TScope>[]; invalidCount: number };
	write(value: T, summary: string): void;
	snapshot(id: string): { summary: string; value: T };
}

export function isDroneSafeMode(env: NodeJS.ProcessEnv = process.env): boolean {
	return env[DRONE_SAFE_MODE_ENV]?.trim() === "1";
}

export function canonicalDigest(value: unknown): string {
	const json = JSON.stringify(value, (_k, item: unknown) =>
		item && typeof item === "object" && !Array.isArray(item)
			? Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
			: item,
	);
	return createHash("sha256")
		.update(json ?? "undefined")
		.digest("hex");
}

export function realpathNative(target: string): string {
	return (typeof realpathSync.native === "function" ? realpathSync.native : realpathSync)(target);
}

export function statNoSymlink(filePath: string, label = "Config") {
	const info = lstatSync(filePath, { throwIfNoEntry: false });
	if (info?.isSymbolicLink()) throw new Error(`${label} symlink rejected: ${filePath}`);
	return info;
}

export function readSafeFile(filePath: string, maxBytes = MAX_SEALED_FILE_BYTES, label = "Config"): string {
	const preInfo = statNoSymlink(filePath, label);
	if (!preInfo?.isFile() || preInfo.nlink > 1 || preInfo.size > maxBytes) {
		throw new Error(`Invalid ${label.toLowerCase()} file: ${filePath}`);
	}
	const openFlags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
	const fd = openSync(filePath, openFlags);
	try {
		const info = fstatSync(fd);
		if (!info.isFile() || info.nlink > 1 || info.size > maxBytes) {
			throw new Error(`Invalid ${label.toLowerCase()} file: ${filePath}`);
		}
		const text = readFileSync(fd, "utf8");
		if (Buffer.byteLength(text, "utf8") > maxBytes) {
			throw new Error(`Invalid ${label.toLowerCase()} file: ${filePath}`);
		}
		return text;
	} finally {
		closeSync(fd);
	}
}

export function writeAtomicVerified(
	filePath: string,
	text: string,
	maxBytes = MAX_SEALED_FILE_BYTES,
	label = "Config",
): void {
	atomicWriteFileSync(filePath, text, { mkdir: false, mode: 0o600 });
	if (readSafeFile(filePath, maxBytes, label) !== text)
		throw new Error(`${label} write mismatch: ${filePath}`);
}

export function resolveCanonicalProjectTrust(
	agentDir: string,
	cwd: string,
	nativeCwd: string,
	lookupTrust: (resolvedAgentDir: string, targetCwd: string) => boolean | null,
	realpathCompat: (target: string) => string = realpathSync,
): boolean {
	const compatCwd = realpathCompat(cwd);
	const candidates = compatCwd === nativeCwd ? [nativeCwd] : [nativeCwd, compatCwd];
	let trusted = false;
	for (const candidate of candidates) {
		const decision = lookupTrust(agentDir, candidate);
		if (decision === false) return false;
		if (decision === true) trusted = true;
	}
	return trusted;
}

interface ResolvedLayerCfg<T> extends SealedJsonLayerOptions<T> {
	readonly label: string;
	readonly maxBytes: number;
	readonly maxHistory: number;
}

function verifyDirs(paths: SealedJsonLayerPaths, label: string): void {
	for (const parent of paths.parentDirs ?? []) statNoSymlink(parent, label);
	statNoSymlink(paths.dir, label);
}

function listHistoryNames(paths: SealedJsonLayerPaths, label: string): string[] {
	verifyDirs(paths, label);
	if (!statNoSymlink(paths.historyDir, label)) return [];
	return readdirSync(paths.historyDir)
		.filter((name) => HISTORY_FILE_RE.test(name))
		.sort()
		.reverse();
}

function computeLayerDigest<T>(cfg: ResolvedLayerCfg<T>, rawText: string): string {
	return cfg.extraDigestParts ? canonicalDigest([rawText, cfg.extraDigestParts()]) : canonicalDigest(rawText);
}

function loadSealedLayer<T>(cfg: ResolvedLayerCfg<T>): SealedJsonLoadResult<T> {
	const { paths, label, maxBytes } = cfg;
	try {
		verifyDirs(paths, label);
		const hasFile = Boolean(statNoSymlink(paths.file, label));
		const hasSeal = Boolean(statNoSymlink(paths.sealFile, label));
		if (!hasFile && !hasSeal && !(cfg.hasExtraArtifacts?.() ?? false)) {
			return { status: "missing", value: cfg.emptyValue() };
		}
		const rawText = readSafeFile(paths.file, maxBytes, label);
		const parsedSeal: unknown = JSON.parse(readSafeFile(paths.sealFile, maxBytes, label));
		const sealSha =
			parsedSeal && typeof parsedSeal === "object" && !Array.isArray(parsedSeal)
				? (parsedSeal as { sha256?: unknown }).sha256
				: undefined;
		if (
			typeof sealSha !== "string" ||
			sealSha !== computeLayerDigest(cfg, rawText) ||
			readSafeFile(paths.file, maxBytes, label) !== rawText
		) {
			return { status: "tampered", value: cfg.emptyValue(), reason: "Seal SHA-256 mismatch" };
		}
		return { status: "ok", value: cfg.validate(JSON.parse(rawText)) };
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		return { status: "tampered", value: cfg.emptyValue(), reason };
	}
}

function readSealedSnapshot<T>(cfg: ResolvedLayerCfg<T>, id: string): { summary: string; value: T } {
	if (!HISTORY_FILE_RE.test(id) || !listHistoryNames(cfg.paths, cfg.label).includes(id))
		throw new Error(`Unknown history snapshot: ${id}`);
	const text = readSafeFile(join(cfg.paths.historyDir, id), cfg.maxBytes, cfg.label);
	if (!id.endsWith(`-${canonicalDigest(text)}.json`)) throw new Error(`Corrupted history snapshot: ${id}`);
	const parsed: unknown = JSON.parse(text);
	assertNoForbiddenKeys(parsed, "history");
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new Error("Invalid history snapshot payload");
	}
	const record = parsed as { summary?: unknown; value?: unknown };
	if (typeof record.summary !== "string") throw new Error("Invalid history summary");
	return { summary: record.summary, value: cfg.validate(record.value) };
}

function writeSealedLayer<T>(cfg: ResolvedLayerCfg<T>, value: T, summary: string): void {
	const { paths, label, maxBytes, maxHistory } = cfg;
	const validated = cfg.validate(value);
	if (typeof summary !== "string" || summary.length > 500) {
		throw new Error(`Invalid ${label.toLowerCase()} history summary`);
	}
	verifyDirs(paths, label);
	statNoSymlink(paths.file, label);
	statNoSymlink(paths.sealFile, label);
	const prior = listHistoryNames(paths, label);
	const stamp = Math.max(Date.now(), Number(prior[0]?.slice(0, 13) ?? 0) + 1);
	if (!Number.isSafeInteger(stamp) || stamp >= 10_000_000_000_000) {
		throw new Error(`Invalid ${label.toLowerCase()} history timestamp`);
	}
	const historyText = JSON.stringify({ value: validated, summary });
	mkdirSync(paths.historyDir, { recursive: true, mode: 0o700 });
	cfg.beforeWrite?.(validated);
	writeAtomicVerified(paths.file, JSON.stringify(validated, null, 2), maxBytes, label);
	const digest = computeLayerDigest(cfg, readSafeFile(paths.file, maxBytes, label));
	writeAtomicVerified(paths.sealFile, JSON.stringify({ sha256: digest }, null, 2), maxBytes, label);
	if (loadSealedLayer(cfg).status !== "ok") throw new Error(`${label} seal verification failed after write`);
	const snapFile = join(paths.historyDir, `${stamp}-${canonicalDigest(historyText)}.json`);
	writeAtomicVerified(snapFile, historyText, maxBytes, label);
	for (const stale of prior.slice(maxHistory - 1)) rmSync(join(paths.historyDir, stale), { force: true });
}

function listHistoryEntries<T, TScope extends string>(cfg: ResolvedLayerCfg<T>, scope: TScope) {
	const entries: SealedHistoryEntry<TScope>[] = [];
	let invalidCount = 0;
	for (const id of listHistoryNames(cfg.paths, cfg.label).slice(0, cfg.maxHistory)) {
		try {
			entries.push({
				id,
				scope,
				timestamp: new Date(Number(id.slice(0, 13))).toISOString(),
				summary: readSealedSnapshot(cfg, id).summary,
			});
		} catch {
			invalidCount += 1;
		}
	}
	return { entries, invalidCount };
}

export function createSealedJsonLayer<T>(options: SealedJsonLayerOptions<T>): SealedJsonLayerHandle<T> {
	const cfg: ResolvedLayerCfg<T> = {
		...options,
		label: options.label ?? "Config",
		maxBytes: options.maxBytes ?? MAX_SEALED_FILE_BYTES,
		maxHistory: Math.max(1, options.maxHistory ?? MAX_HISTORY_SNAPSHOTS),
	};
	return {
		load: () => loadSealedLayer(cfg),
		snapshot: (id) => readSealedSnapshot(cfg, id),
		write: (value, summary) => writeSealedLayer(cfg, value, summary),
		list: <TScope extends string>(scope: TScope) => listHistoryEntries(cfg, scope),
	};
}
