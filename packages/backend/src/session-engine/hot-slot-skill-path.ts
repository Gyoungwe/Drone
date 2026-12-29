import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, realpathSync, renameSync, rmdirSync, symlinkSync, unlinkSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import type { LoadSkillsResult } from "@earendil-works/pi-coding-agent";

const SAFE_SLOT_ID_RE = /^(?!\.\.?$)(?!\.staging-)(?!\.backup-)[A-Za-z0-9._-]+$/u;
const HOT_SLOTS_POSIX_RE = /(^|\/)hot-slots(\/)slots(\/)([^/]+)(?:(\/)(.*))?$/u;
const HOT_SLOTS_WIN_RE = /(^|[\\/])hot-slots([\\/])slots([\\/])([^\\/]+)(?:([\\/])(.*))?$/u;
const CURRENT_ALIAS_NAME = "current";

export interface HotSlotSkillPathParts {
	readonly hotSlotsDir: string;
	readonly slotId: string;
	readonly slotDir: string;
	readonly relativeRest: string;
	readonly separator: "/" | "\\";
}

export interface HotSlotAliasOptions {
	readonly platform?: NodeJS.Platform;
	readonly createSymlink?: (target: string, linkPath: string, type?: "dir" | "junction") => void;
}

const realpathNative = realpathSync.native ?? realpathSync;

function lstatOrNull(targetPath: string) {
	try {
		return lstatSync(targetPath);
	} catch {
		return null;
	}
}

function realpathOrNull(targetPath: string): string | null {
	try {
		return realpathNative(targetPath);
	} catch {
		return null;
	}
}

function normalizeForPlatformCompare(targetPath: string, platform: NodeJS.Platform): string {
	const cleaned = platform === "win32" ? targetPath.replaceAll("\\", "/") : targetPath;
	return platform === "darwin" || platform === "win32" ? cleaned.toLowerCase() : cleaned;
}

function sameRealPath(a: string | null, b: string | null, platform: NodeJS.Platform): boolean {
	if (!a || !b) return false;
	return normalizeForPlatformCompare(a, platform) === normalizeForPlatformCompare(b, platform);
}

/** True iff `targetReal` equals `rootReal` or is strictly nested beneath it (blocks sibling-prefix collisions). */
function isSameOrInsideRealPath(rootReal: string, targetReal: string, platform: NodeJS.Platform): boolean {
	const normRoot = normalizeForPlatformCompare(rootReal, platform);
	const normTarget = normalizeForPlatformCompare(targetReal, platform);
	const rel = relative(normRoot, normTarget);
	return (
		rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`) && !rel.startsWith("../"))
	);
}

function hasSafeRelativeSegments(relativeRest: string, platform: NodeJS.Platform): boolean {
	if (!relativeRest) return true;
	const segments = platform === "win32" ? relativeRest.split(/[\\/]/u) : relativeRest.split("/");
	return segments.every(
		(segment) => segment.length > 0 && segment !== "." && segment !== ".." && !segment.includes(":"),
	);
}

/** Parse `<hotSlotsDir>/slots/<slotId>(/<rest>)?` into its components; undefined for non-hot-slot or traversal paths. */
export function parseHotSlotPath(
	rawPath: string,
	platform: NodeJS.Platform = process.platform,
): HotSlotSkillPathParts | undefined {
	if (!rawPath || rawPath.includes("\0")) return undefined;
	if (platform !== "win32" && rawPath.includes("\\")) return undefined;
	const match = (platform === "win32" ? HOT_SLOTS_WIN_RE : HOT_SLOTS_POSIX_RE).exec(rawPath);
	if (!match) return undefined;
	const separator = (match[2] === "\\" ? "\\" : "/") as "/" | "\\";
	if (platform !== "win32" && separator === "\\") return undefined;
	const slotId = match[4] ?? "";
	if (!SAFE_SLOT_ID_RE.test(slotId)) return undefined;
	const relativeRest = match[6] ?? "";
	if (!hasSafeRelativeSegments(relativeRest, platform)) return undefined;
	const matchIndex = match.index;
	const leadingSep = match[1] ?? "";
	const hotSlotsDir = `${rawPath.slice(0, matchIndex)}${leadingSep}hot-slots`;
	const slotDir = `${hotSlotsDir}${separator}slots${separator}${slotId}`;
	return { hotSlotsDir, slotId, slotDir, relativeRest, separator };
}

function isEnoent(error: unknown): boolean {
	return Boolean(error && typeof error === "object" && (error as { code?: unknown }).code === "ENOENT");
}

function removeExistingLinkSafely(linkPath: string, platform: NodeJS.Platform): boolean {
	const st = lstatOrNull(linkPath);
	if (!st) return true;
	if (!st.isSymbolicLink()) return false;
	try {
		unlinkSync(linkPath);
		return true;
	} catch (error) {
		if (isEnoent(error)) return true;
		if (platform !== "win32") return false;
	}
	try {
		rmdirSync(linkPath);
		return true;
	} catch (error) {
		return isEnoent(error);
	}
}

function isAliasPointingTo(aliasDir: string, realSlotDir: string, platform: NodeJS.Platform): boolean {
	const st = lstatOrNull(aliasDir);
	return Boolean(st?.isSymbolicLink() && sameRealPath(realpathOrNull(aliasDir), realSlotDir, platform));
}

function resolveVerifiedSlotDir(
	hotSlotsDir: string,
	slotId: string,
	platform: NodeJS.Platform,
): string | undefined {
	if (!SAFE_SLOT_ID_RE.test(slotId)) return undefined;
	const realHotSlotsDir = realpathOrNull(hotSlotsDir);
	if (!realHotSlotsDir) return undefined;
	const slotsRoot = join(hotSlotsDir, "slots");
	const slotsRootStat = lstatOrNull(slotsRoot);
	if (!slotsRootStat || slotsRootStat.isSymbolicLink() || !slotsRootStat.isDirectory()) return undefined;
	const realSlotsRoot = realpathOrNull(slotsRoot);
	if (!realSlotsRoot || !isSameOrInsideRealPath(realHotSlotsDir, realSlotsRoot, platform)) return undefined;

	const slotDir = join(slotsRoot, slotId);
	const slotStat = lstatOrNull(slotDir);
	if (!slotStat || slotStat.isSymbolicLink() || !slotStat.isDirectory()) return undefined;
	const realSlotDir = realpathOrNull(slotDir);
	if (!realSlotDir || !isSameOrInsideRealPath(realSlotsRoot, realSlotDir, platform)) return undefined;
	return realSlotDir;
}

/**
 * Ensure `<hotSlotsDir>/current` is a stable symlink (POSIX) or NTFS directory junction (Windows)
 * pointing to `<hotSlotsDir>/slots/<slotId>`. Returns the alias directory path when ready and verified,
 * or `undefined` when unavailable (e.g. missing slot, non-symlink conflict, symlink escape, or Windows EPERM).
 */
export function ensureHotSlotCurrentAlias(
	hotSlotsDir: string,
	slotId: string,
	options: HotSlotAliasOptions = {},
): string | undefined {
	const platform = options.platform ?? process.platform;
	const makeLink = options.createSymlink ?? ((target, linkPath, type) => symlinkSync(target, linkPath, type));
	const realSlotDir = resolveVerifiedSlotDir(hotSlotsDir, slotId, platform);
	if (!realSlotDir) return undefined;

	const aliasDir = join(hotSlotsDir, CURRENT_ALIAS_NAME);
	const existingStat = lstatOrNull(aliasDir);
	if (existingStat) {
		if (!existingStat.isSymbolicLink()) return undefined;
		if (sameRealPath(realpathOrNull(aliasDir), realSlotDir, platform)) return aliasDir;
	}

	if (platform === "win32") {
		if (existingStat && !removeExistingLinkSafely(aliasDir, platform)) return undefined;
		try {
			makeLink(realSlotDir, aliasDir, "junction");
		} catch {
			return isAliasPointingTo(aliasDir, realSlotDir, platform) ? aliasDir : undefined;
		}
		return isAliasPointingTo(aliasDir, realSlotDir, platform) ? aliasDir : undefined;
	}

	const tmpLink = join(
		hotSlotsDir,
		`.${CURRENT_ALIAS_NAME}-${process.pid}-${randomBytes(8).toString("hex")}`,
	);
	try {
		makeLink(join("slots", slotId), tmpLink, "dir");
		renameSync(tmpLink, aliasDir);
	} catch {
		try {
			if (existsSync(tmpLink) || lstatOrNull(tmpLink)) unlinkSync(tmpLink);
		} catch {
			// Best-effort cleanup of temp symlink.
		}
		return isAliasPointingTo(aliasDir, realSlotDir, platform) ? aliasDir : undefined;
	}
	return isAliasPointingTo(aliasDir, realSlotDir, platform) ? aliasDir : undefined;
}

/**
 * Rewrite a hot-slot skill path `<hotSlotsDir>/slots/<slotId>/<rest>` to `<hotSlotsDir>/current/<rest>`
 * after ensuring the stable `current` alias points to `<slotId>` and verifying the resolved target stays
 * inside the slot directory (blocking path traversal and symlink escapes). Falls back to `rawPath` otherwise.
 */
export function stabilizeHotSlotSkillPath(rawPath: string, options?: HotSlotAliasOptions): string {
	const platform = options?.platform ?? process.platform;
	const parsed = parseHotSlotPath(rawPath, platform);
	if (!parsed || (platform !== "win32" && parsed.separator === "\\")) return rawPath;
	const realSlotDir = resolveVerifiedSlotDir(parsed.hotSlotsDir, parsed.slotId, platform);
	if (!realSlotDir) return rawPath;
	const aliasDir = ensureHotSlotCurrentAlias(parsed.hotSlotsDir, parsed.slotId, options);
	if (!aliasDir) return rawPath;
	const stableBase = `${parsed.hotSlotsDir}${parsed.separator}${CURRENT_ALIAS_NAME}`;
	const candidate = parsed.relativeRest
		? `${stableBase}${parsed.separator}${parsed.relativeRest}`
		: stableBase;
	const checkPath =
		parsed.separator === sep
			? candidate
			: join(
					aliasDir,
					...(platform === "win32" ? parsed.relativeRest.split(/[\\/]/u) : parsed.relativeRest.split("/")),
				);
	const realCheckPath = realpathOrNull(checkPath);
	if (!realCheckPath || !isSameOrInsideRealPath(realSlotDir, realCheckPath, platform)) return rawPath;
	return candidate;
}

/** Stabilize hot-slot skill `<location>` paths across a `LoadSkillsResult`. */
export function stabilizeHotSlotSkillsResult(
	result: LoadSkillsResult,
	options?: HotSlotAliasOptions,
): LoadSkillsResult {
	let changed = false;
	const skills = result.skills.map((skill) => {
		const nextFilePath = stabilizeHotSlotSkillPath(skill.filePath, options);
		const nextBaseDir = stabilizeHotSlotSkillPath(skill.baseDir, options);
		const nextSourcePath = skill.sourceInfo?.path
			? stabilizeHotSlotSkillPath(skill.sourceInfo.path, options)
			: skill.sourceInfo?.path;
		const nextSourceBase = skill.sourceInfo?.baseDir
			? stabilizeHotSlotSkillPath(skill.sourceInfo.baseDir, options)
			: skill.sourceInfo?.baseDir;
		if (
			nextFilePath === skill.filePath &&
			nextBaseDir === skill.baseDir &&
			nextSourcePath === skill.sourceInfo?.path &&
			nextSourceBase === skill.sourceInfo?.baseDir
		) {
			return skill;
		}
		changed = true;
		return {
			...skill,
			filePath: nextFilePath,
			baseDir: nextBaseDir,
			...(skill.sourceInfo
				? {
						sourceInfo: {
							...skill.sourceInfo,
							path: nextSourcePath ?? skill.sourceInfo.path,
							...(nextSourceBase !== undefined ? { baseDir: nextSourceBase } : {}),
						},
					}
				: {}),
		};
	});
	return changed ? { ...result, skills } : result;
}

/** Stabilize hot-slot skill `<location>` paths in-place on `systemPromptOptions.skills`. */
export function stabilizePromptSkillsInPlace(
	skills: Array<{ filePath: string; baseDir?: string }> | undefined,
	options?: HotSlotAliasOptions,
): void {
	if (!skills?.length) return;
	for (const skill of skills) {
		const nextFilePath = stabilizeHotSlotSkillPath(skill.filePath, options);
		if (nextFilePath !== skill.filePath) skill.filePath = nextFilePath;
		if (typeof skill.baseDir === "string") {
			const nextBaseDir = stabilizeHotSlotSkillPath(skill.baseDir, options);
			if (nextBaseDir !== skill.baseDir) skill.baseDir = nextBaseDir;
		}
	}
}
