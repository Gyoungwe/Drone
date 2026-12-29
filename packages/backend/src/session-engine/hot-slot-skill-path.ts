import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, realpathSync, renameSync, rmdirSync, symlinkSync, unlinkSync } from "node:fs";
import { join, sep } from "node:path";
import type { LoadSkillsResult } from "@earendil-works/pi-coding-agent";

const SAFE_SLOT_ID_RE = /^(?!\.\.?$)(?!\.staging-)(?!\.backup-)[A-Za-z0-9._-]+$/u;
const HOT_SLOTS_SEGMENT_RE = /(^|[\\/])hot-slots([\\/])slots([\\/])([^\\/]+)(?:([\\/])(.*))?$/u;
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

/** Parse `<hotSlotsDir>/slots/<slotId>(/<rest>)?` into its components; undefined for non-hot-slot paths. */
export function parseHotSlotPath(rawPath: string): HotSlotSkillPathParts | undefined {
	if (!rawPath || rawPath.includes("\0")) return undefined;
	const match = HOT_SLOTS_SEGMENT_RE.exec(rawPath);
	if (!match) return undefined;
	const separator = (match[2] === "\\" ? "\\" : "/") as "/" | "\\";
	const slotId = match[4] ?? "";
	if (!SAFE_SLOT_ID_RE.test(slotId)) return undefined;
	const relativeRest = match[6] ?? "";
	const matchIndex = match.index;
	const leadingSep = match[1] ?? "";
	const hotSlotsDir = `${rawPath.slice(0, matchIndex)}${leadingSep}hot-slots`;
	const slotDir = `${hotSlotsDir}${separator}slots${separator}${slotId}`;
	return { hotSlotsDir, slotId, slotDir, relativeRest, separator };
}

function removeExistingLinkSafely(linkPath: string, platform: NodeJS.Platform): boolean {
	const st = lstatOrNull(linkPath);
	if (!st) return true;
	if (!st.isSymbolicLink()) return false;
	try {
		unlinkSync(linkPath);
		return true;
	} catch {
		if (platform !== "win32") return false;
	}
	try {
		rmdirSync(linkPath);
		return true;
	} catch {
		return false;
	}
}

/**
 * Ensure `<hotSlotsDir>/current` is a stable symlink (POSIX) or NTFS directory junction (Windows)
 * pointing to `<hotSlotsDir>/slots/<slotId>`. Returns the alias directory path when ready and verified,
 * or `undefined` when unavailable (e.g. missing slot, non-symlink conflict, or Windows permission error).
 */
export function ensureHotSlotCurrentAlias(
	hotSlotsDir: string,
	slotId: string,
	options: HotSlotAliasOptions = {},
): string | undefined {
	if (!SAFE_SLOT_ID_RE.test(slotId)) return undefined;
	const platform = options.platform ?? process.platform;
	const makeLink = options.createSymlink ?? ((target, linkPath, type) => symlinkSync(target, linkPath, type));
	const slotDir = join(hotSlotsDir, "slots", slotId);
	const slotStat = lstatOrNull(slotDir);
	if (!slotStat || slotStat.isSymbolicLink() || !slotStat.isDirectory()) return undefined;
	const realSlotDir = realpathOrNull(slotDir);
	if (!realSlotDir) return undefined;

	const aliasDir = join(hotSlotsDir, CURRENT_ALIAS_NAME);
	const existingStat = lstatOrNull(aliasDir);
	if (existingStat) {
		if (!existingStat.isSymbolicLink()) return undefined;
		if (realpathOrNull(aliasDir) === realSlotDir) return aliasDir;
	}

	if (platform === "win32") {
		if (existingStat && !removeExistingLinkSafely(aliasDir, platform)) return undefined;
		try {
			makeLink(slotDir, aliasDir, "junction");
		} catch {
			return undefined;
		}
		return realpathOrNull(aliasDir) === realSlotDir ? aliasDir : undefined;
	}

	const tmpLink = join(
		hotSlotsDir,
		`.${CURRENT_ALIAS_NAME}-${process.pid}-${randomBytes(4).toString("hex")}`,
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
		return undefined;
	}
	return realpathOrNull(aliasDir) === realSlotDir ? aliasDir : undefined;
}

/**
 * Rewrite a hot-slot skill path `<hotSlotsDir>/slots/<slotId>/<rest>` to `<hotSlotsDir>/current/<rest>`
 * after ensuring the stable `current` alias points to `<slotId>`. Falls back to `rawPath` unchanged
 * whenever the path is not inside a hot-slot or alias creation fails.
 */
export function stabilizeHotSlotSkillPath(rawPath: string, options?: HotSlotAliasOptions): string {
	const parsed = parseHotSlotPath(rawPath);
	if (!parsed) return rawPath;
	const aliasDir = ensureHotSlotCurrentAlias(parsed.hotSlotsDir, parsed.slotId, options);
	if (!aliasDir) return rawPath;
	const stableBase = `${parsed.hotSlotsDir}${parsed.separator}${CURRENT_ALIAS_NAME}`;
	const candidate = parsed.relativeRest
		? `${stableBase}${parsed.separator}${parsed.relativeRest}`
		: stableBase;
	const checkPath =
		parsed.separator === sep ? candidate : join(aliasDir, ...parsed.relativeRest.split(/[\\/]/u));
	return existsSync(checkPath) ? candidate : rawPath;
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
