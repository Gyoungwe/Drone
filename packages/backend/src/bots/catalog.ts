import { createHash, randomBytes } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import {
	constantTimeHexEqual,
	NSH_HOT_MANIFEST_FILENAME,
	NSH_HOT_MANIFEST_SIG_FILENAME,
	PUBLIC_KEYS,
	verifyNshHotManifest,
} from "../nsh-host/nsh-updater-crypto";
import { droneDir } from "../storage/drone-dir";

export const MAIN_BOT_ID = "main";
export const SCOUT_BOT_ID = "scout";
export const BOT_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/u;

const SAFE_HOT_SLOT_RE = /^(?!\.\.?$)[A-Za-z0-9._-]+$/u;
const WIN_RESERVED_SLOT_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/iu;
const realpathNative = realpathSync.native ?? realpathSync;

export function generateBotId(): string {
	return `bot-${randomBytes(4).toString("hex")}`;
}

export function bundledDigest(content: string): string {
	return createHash("sha256").update(content.replaceAll("\r\n", "\n"), "utf8").digest("hex");
}

export const userBotsDir = (agentDir: string): string => join(agentDir, "agents");

export interface HotSlotTrustOptions {
	readonly agentDir: string;
	readonly env?: NodeJS.ProcessEnv;
	/** Optional Ed25519 verification keys override for unit tests; production uses compiled `PUBLIC_KEYS`. */
	readonly publicKeys?: Readonly<Record<string, string>>;
}

/**
 * Shipped bot definitions: directory + compiled digest manifest (verified via `botDigests` in `nsh-host/cli.ts`).
 * Only files inside `dir` (or an explicitly trusted active hot-update slot) whose relative path and
 * LF-normalized sha256 match `digests` are treated as bundled.
 */
export interface BundledBots {
	readonly dir: string;
	readonly extraDirs?: readonly string[];
	readonly digests: Readonly<Record<string, string>>;
	readonly hotSlotTrust?: HotSlotTrustOptions;
}

export interface BundledVerifyResult {
	readonly ok: boolean;
	readonly error?: string;
}

function isStrictRelativeChild(root: string, target: string): string | undefined {
	const rel = relative(root, target);
	if (!rel || isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`)) return undefined;
	return rel;
}

function isRegularNonSymlinkDir(dirPath: string): boolean {
	try {
		const st = lstatSync(dirPath);
		return !st.isSymbolicLink() && st.isDirectory();
	} catch {
		return false;
	}
}

function isRegularNonSymlinkFile(filePath: string): boolean {
	try {
		const st = lstatSync(filePath);
		return !st.isSymbolicLink() && st.isFile();
	} catch {
		return false;
	}
}

function isSafeHotSlotId(slotId: string): boolean {
	return (
		Boolean(slotId) &&
		SAFE_HOT_SLOT_RE.test(slotId) &&
		!slotId.includes("..") &&
		!slotId.endsWith(".") &&
		!WIN_RESERVED_SLOT_RE.test(slotId)
	);
}

function readValidSlotHostManifest(slotDir: string): { readonly entrySha256: string } | undefined {
	const manifestPath = join(slotDir, "host-manifest.json");
	if (!isRegularNonSymlinkFile(manifestPath)) return undefined;
	try {
		const parsed = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
		if (
			!parsed ||
			typeof parsed !== "object" ||
			Array.isArray(parsed) ||
			parsed.schemaVersion !== 1 ||
			parsed.entry !== "nsh-host.mjs" ||
			typeof parsed.entrySha256 !== "string" ||
			!SHA256_HEX_RE.test(parsed.entrySha256) ||
			!parsed.agents ||
			typeof parsed.agents !== "object" ||
			Array.isArray(parsed.agents)
		) {
			return undefined;
		}
		return { entrySha256: parsed.entrySha256.toLowerCase() };
	} catch {
		return undefined;
	}
}

function verifySignedSlotManifest(
	realSlotDir: string,
	activeSlot: string,
	hostEntrySha256: string,
	publicKeys?: Readonly<Record<string, string>>,
): boolean {
	const manifestPath = join(realSlotDir, NSH_HOT_MANIFEST_FILENAME);
	const sigPath = join(realSlotDir, NSH_HOT_MANIFEST_SIG_FILENAME);
	if (!isRegularNonSymlinkFile(manifestPath) || !isRegularNonSymlinkFile(sigPath)) return false;
	try {
		const rawBytes = readFileSync(manifestPath);
		const sigBase64 = readFileSync(sigPath, "utf8").trim();
		const verified = verifyNshHotManifest(rawBytes, sigBase64, {
			highWaterSeq: 0,
			shellVersion: "999.999.999",
			allowEqualSeq: true,
			publicKeys: publicKeys ?? PUBLIC_KEYS,
		});
		if (!verified.ok || verified.slotId !== activeSlot) return false;
		if (
			!verified.manifest.entrySha256 ||
			!constantTimeHexEqual(verified.manifest.entrySha256, hostEntrySha256)
		) {
			return false;
		}
		return true;
	} catch {
		return false;
	}
}

function resolveTrustedSlotSubdir(
	slotDir: string,
	realSlotDir: string,
	segments: readonly string[],
): string[] {
	let lexical = slotDir;
	let real = realSlotDir;
	for (const segment of segments) {
		lexical = join(lexical, segment);
		real = join(real, segment);
		if (!isRegularNonSymlinkDir(lexical) || !isRegularNonSymlinkDir(real)) return [];
	}
	try {
		const realCandidate = realpathNative(real);
		const rel = relative(realSlotDir, realCandidate).replaceAll("\\", "/");
		if (rel !== segments.join("/")) return [];
		return lexical === realCandidate ? [realCandidate] : [resolve(lexical), realCandidate];
	} catch {
		return [];
	}
}

function hasSymlinkInRelativePath(root: string, rel: string): boolean {
	const parts = rel.split(/[\\/]/u).filter(Boolean);
	let current = root;
	for (let i = 0; i < parts.length; i += 1) {
		current = join(current, parts[i] ?? "");
		const isLast = i === parts.length - 1;
		if (isLast ? !isRegularNonSymlinkFile(current) : !isRegularNonSymlinkDir(current)) {
			return true;
		}
	}
	return false;
}

function readActiveHotSlotId(hotSlotsDir: string): string | undefined {
	const statePath = join(hotSlotsDir, "state.json");
	if (!isRegularNonSymlinkFile(statePath)) return undefined;
	try {
		const parsed = JSON.parse(readFileSync(statePath, "utf8")) as Record<string, unknown>;
		const activeSlot = typeof parsed?.activeSlot === "string" ? parsed.activeSlot : "";
		return isSafeHotSlotId(activeSlot) ? activeSlot : undefined;
	} catch {
		return undefined;
	}
}

const SLOT_AGENT_SEGMENTS: readonly (readonly string[])[] = [
	["harness", "agents"],
	["extension-packages", "node_modules", "@gyoungwe", "drone-harness", "agents"],
];

/**
 * Resolve the shipped agent directories inside the single currently active, verified hot-update slot.
 * Strictly fail-closed: rejects inactive slots, `ui-staging`, symlinks (including intermediate dirs),
 * path traversal, Windows reserved names / trailing dots, and unsigned or tampered manifests.
 */
export function resolveActiveHotSlotBundledDirs(
	agentDir: string,
	_primaryBundledDir: string,
	env: NodeJS.ProcessEnv = process.env,
	publicKeys?: Readonly<Record<string, string>>,
): string[] {
	const override = env.DRONE_UPDATE_STATE_DIR?.trim();
	const hotSlotsDir =
		override && isAbsolute(override) && !override.includes("\0")
			? resolve(override)
			: join(droneDir(agentDir), "nsh", "hot-slots");
	if (!isRegularNonSymlinkDir(hotSlotsDir)) return [];
	const activeSlot = readActiveHotSlotId(hotSlotsDir);
	if (!activeSlot) return [];
	const envActiveSlot = env.DRONE_ACTIVE_HOT_SLOT?.trim();
	if (envActiveSlot && (!isSafeHotSlotId(envActiveSlot) || envActiveSlot !== activeSlot)) return [];
	const slotsRoot = join(hotSlotsDir, "slots");
	const slotDir = join(slotsRoot, activeSlot);
	if (!isRegularNonSymlinkDir(slotsRoot) || !isRegularNonSymlinkDir(slotDir)) return [];
	let realSlotsRoot: string;
	let realSlotDir: string;
	try {
		realSlotsRoot = realpathNative(slotsRoot);
		realSlotDir = realpathNative(slotDir);
	} catch {
		return [];
	}
	if (relative(realSlotsRoot, realSlotDir).replaceAll("\\", "/") !== activeSlot) return [];
	const hostManifest = readValidSlotHostManifest(realSlotDir);
	if (!hostManifest) return [];
	if (!verifySignedSlotManifest(realSlotDir, activeSlot, hostManifest.entrySha256, publicKeys)) {
		return [];
	}
	const trusted: string[] = [];
	for (const segments of SLOT_AGENT_SEGMENTS) {
		trusted.push(...resolveTrustedSlotSubdir(slotDir, realSlotDir, segments));
	}
	return [...new Set(trusted)];
}

function collectTrustedRoots(bundled: BundledBots): string[] {
	const roots: string[] = [];
	for (const dir of [bundled.dir, ...(bundled.extraDirs ?? [])]) {
		const resolved = resolve(dir);
		roots.push(resolved);
		if (isRegularNonSymlinkDir(resolved)) {
			try {
				roots.push(realpathNative(resolved));
			} catch {
				// Ignore unreadable realpath; lexical root remains checked.
			}
		}
	}
	if (bundled.hotSlotTrust) {
		roots.push(
			...resolveActiveHotSlotBundledDirs(
				bundled.hotSlotTrust.agentDir,
				bundled.dir,
				bundled.hotSlotTrust.env,
				bundled.hotSlotTrust.publicKeys,
			),
		);
	}
	return [...new Set(roots)];
}

function matchTrustedRoot(
	bundled: BundledBots,
	target: string,
): { readonly root: string; readonly rel: string } | undefined {
	for (const root of collectTrustedRoots(bundled)) {
		const rel = isStrictRelativeChild(root, target);
		if (rel) return { root, rel };
	}
	return undefined;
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
	const target = resolve(sourcePath);
	const matched = matchTrustedRoot(bundled, target);
	if (!matched) {
		return { ok: false, error: `Bundled bot path is outside shipped directory: ${sourcePath}` };
	}
	const key = matched.rel.replaceAll("\\", "/");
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
		realRoot = realpathNative(matched.root);
		realTarget = realpathNative(target);
	} catch {
		return { ok: false, error: `Bundled bot file does not exist: ${sourcePath}` };
	}
	if (hasSymlinkInRelativePath(matched.root, matched.rel)) {
		return { ok: false, error: `Bundled bot symlink escapes shipped directory: ${sourcePath}` };
	}
	const realRel = isStrictRelativeChild(realRoot, realTarget);
	if (!realRel) {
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
