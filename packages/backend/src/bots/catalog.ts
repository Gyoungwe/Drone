import { createHash, randomBytes } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

export const MAIN_BOT_ID = "main";
export const SCOUT_BOT_ID = "scout";
export const ANALYSIS_BOT_ID = "analysis";
export const REVIEW_BOT_ID = "review";
export const BOT_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/u;

export function generateBotId(): string {
	return `bot-${randomBytes(4).toString("hex")}`;
}

export function bundledDigest(content: string): string {
	return createHash("sha256").update(content.replace(/\r\n/gu, "\n"), "utf8").digest("hex");
}

export const userBotsDir = (agentDir: string): string => join(agentDir, "agents");
export const projectBotsDir = (cwd: string): string => join(cwd, ".pi", "agents");

/**
 * Shipped bot definitions: directory + compiled digest manifest (`bundled-bots-manifest.ts`).
 * Only files inside `dir` whose relative path and LF-normalized sha256 match `digests` are treated as bundled.
 */
export interface BundledBots {
	readonly dir: string;
	readonly digests: Readonly<Record<string, string>>;
}

export interface BundledVerifyResult {
	readonly ok: boolean;
	readonly error?: string;
}

/**
 * Verify a candidate bundled bot file against the compiled digest manifest.
 * Prevents tampering with shipped bot definitions to bypass first-use approval.
 */
export function verifyBundledBotDigest(
	bundled: BundledBots | undefined,
	sourcePath: string,
	sha256: string,
	botId?: string,
): BundledVerifyResult {
	if (!bundled) {
		return { ok: false, error: "No bundled bot manifest is configured on this host." };
	}
	if (!sourcePath || !sha256) {
		return { ok: false, error: "Bundled bot verification requires non-empty path and sha256." };
	}
	const root = resolve(bundled.dir);
	const target = resolve(sourcePath);
	const rel = relative(root, target);
	if (!rel || isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`)) {
		return { ok: false, error: `Bundled bot path is outside shipped directory: ${sourcePath}` };
	}
	const key = rel.replaceAll("\\", "/");
	if (botId !== undefined) {
		const normalizedId = botId.trim();
		if (!normalizedId || key !== `${normalizedId}.md`) {
			return {
				ok: false,
				error: `Bundled bot id "${botId}" does not match manifest path "${key}".`,
			};
		}
	}
	if (!Object.hasOwn(bundled.digests, key)) {
		return { ok: false, error: `Bundled bot "${key}" is not listed in the shipped manifest.` };
	}
	const expected = bundled.digests[key];
	if (!expected) {
		return { ok: false, error: `Bundled bot "${key}" is not listed in the shipped manifest.` };
	}
	let realRoot: string;
	let realTarget: string;
	try {
		realRoot = realpathSync(root);
		realTarget = realpathSync(target);
	} catch {
		return { ok: false, error: `Bundled bot file does not exist: ${sourcePath}` };
	}
	const realRel = relative(realRoot, realTarget);
	if (!realRel || isAbsolute(realRel) || realRel === ".." || realRel.startsWith(`..${sep}`)) {
		return { ok: false, error: `Bundled bot symlink escapes shipped directory: ${sourcePath}` };
	}
	if (realRel.replaceAll("\\", "/") !== key) {
		return { ok: false, error: `Bundled bot symlink target mismatch: ${sourcePath}` };
	}
	let rawContent: string;
	try {
		rawContent = readFileSync(realTarget, "utf8");
	} catch {
		return { ok: false, error: `Bundled bot file could not be read: ${sourcePath}` };
	}
	const onDiskLfDigest = bundledDigest(rawContent);
	if (onDiskLfDigest !== expected) {
		return { ok: false, error: `Bundled bot "${key}" digest mismatch on disk (tampered or stale).` };
	}
	const rawDigest = createHash("sha256").update(rawContent, "utf8").digest("hex");
	if (sha256 !== expected && sha256 !== rawDigest) {
		return { ok: false, error: `Bundled bot "${key}" digest mismatch (tampered or stale).` };
	}
	return { ok: true };
}
