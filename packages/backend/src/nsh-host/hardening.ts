import { createHash, timingSafeEqual } from "node:crypto";
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { REDACTED, redactSecrets } from "@gyoungwe/drone-contracts";
import { isLoopbackUpdateBaseUrl } from "./nsh-updater-crypto";
import { NshHostError } from "./types";

const SHA256_RE = /^[0-9a-f]{64}$/i;
const SAFE_ENTRY_RE = /^(?!\.\.?$)[A-Za-z0-9._-]+$/;
const WIN_SYSTEM_ROOT_RE = /^[A-Za-z]:\\(?:[^\\/:*?"<>|\r\n]+\\?)*$/;

const installation = new URL("../../../../", import.meta.url);
const preload = new URL("node_modules/jiti/lib/jiti-register.mjs", installation);
const devEntryUrl = new URL("./cli.ts", import.meta.url);

// Capture before filtering process.env. Distribution bundles must never include .git.
const skipHashes =
	process.env.DRONE_NSH_DEV_SKIP_HASH === "1" &&
	process.env.NODE_ENV === "development" &&
	existsSync(new URL(".git", installation));

// Single-source development integrity pins (env override captured before sanitizeEnv).
export const DEV_ENTRY_SHA256 = "56748577bfb0e73dbfc8cbd674467454e64bd34072d5e7e8ea59872cdde990db";
export const DEV_PRELOAD_SHA256 = "11e95e8927697942853bc80599c990c000be9a0000156043d5fe920e1f9dabfc";
const envEntrySha = process.env.DRONE_NSH_DEV_ENTRY_SHA256?.trim();
const envPreloadSha = process.env.DRONE_NSH_DEV_PRELOAD_SHA256?.trim();
const activeDevEntrySha = envEntrySha && SHA256_RE.test(envEntrySha) ? envEntrySha : DEV_ENTRY_SHA256;
const activeDevPreloadSha =
	envPreloadSha && SHA256_RE.test(envPreloadSha) ? envPreloadSha : DEV_PRELOAD_SHA256;
const devManifest = [
	[devEntryUrl, activeDevEntrySha],
	[preload, activeDevPreloadSha],
] as const;

export type HostRuntimeMode = "packaged" | "development";

export interface HostManifest {
	readonly schemaVersion: 1;
	readonly entry: string;
	readonly entrySha256: string;
	readonly agents: Readonly<Record<string, string>>;
	readonly builtAt: string;
}

export interface HostLayout {
	readonly mode: HostRuntimeMode;
	readonly bundleDir: string | null;
	readonly manifestPath: string | null;
	readonly entryPath: string;
	readonly extensionRoots: readonly string[];
	readonly bundledBotsDir: string;
}

export interface ResolveHostLayoutOptions {
	readonly env?: NodeJS.ProcessEnv;
	readonly entryUrl?: string;
	readonly exists?: (path: string) => boolean;
}

export interface HostIntegrityOptions {
	readonly mode?: HostRuntimeMode;
	readonly bundleDir?: string;
	readonly entryUrl?: string;
	readonly expectedSha256?: string;
	readonly read?: (url: URL) => Buffer;
}

export interface HostIntegrityResult {
	readonly mode: HostRuntimeMode;
	readonly entrySha256: string | null;
	readonly manifest: HostManifest | null;
}

export interface HardeningCheckOptions {
	readonly env?: NodeJS.ProcessEnv;
	readonly execArgv?: readonly string[];
	readonly entry?: string;
	readonly entryUrl?: string;
	readonly mode?: HostRuntimeMode;
	readonly bundleDir?: string;
	readonly platform?: NodeJS.Platform;
}

function sha256Equal(actualHex: string, expectedHex: string): boolean {
	if (!SHA256_RE.test(actualHex) || !SHA256_RE.test(expectedHex)) return false;
	const left = Buffer.from(actualHex.toLowerCase(), "utf8");
	const right = Buffer.from(expectedHex.toLowerCase(), "utf8");
	return left.length === right.length && timingSafeEqual(left, right);
}

function failRuntime(message: string): never {
	throw new NshHostError("INSECURE_RUNTIME", message);
}

function getEnv(env: NodeJS.ProcessEnv, key: string, platform: NodeJS.Platform): string | undefined {
	if (platform !== "win32") return env[key];
	const lower = key.toLowerCase();
	return Object.entries(env).find(([k]) => k.toLowerCase() === lower)?.[1];
}

function assertRegularEntry(targetPath: string, kind: "file" | "dir", label: string): void {
	const st = lstatSync(targetPath, { throwIfNoEntry: false });
	if (!st) failRuntime(`${label} is missing: ${targetPath}`);
	if (st.isSymbolicLink() || (kind === "file" ? !st.isFile() : !st.isDirectory()))
		failRuntime(`${label} must be a non-symlink ${kind === "file" ? "regular file" : "directory"}`);
}

function sameFilePath(actualPath: string, expectedPath: string, platform: NodeJS.Platform): boolean {
	const normalize = (p: string): string => {
		const resolved = (() => {
			try {
				return realpathSync(p);
			} catch {
				return resolve(p);
			}
		})();
		return platform === "win32" ? resolved.toLowerCase() : resolved;
	};
	return normalize(actualPath) === normalize(expectedPath);
}

export function resolveHostLayout(options: ResolveHostLayoutOptions = {}): HostLayout {
	const env = options.env ?? process.env;
	const rawEntryUrl = options.entryUrl ?? import.meta.url;
	const selfDir = dirname(fileURLToPath(rawEntryUrl));
	const explicitBundleDir = env.DRONE_NSH_HOST_BUNDLE_DIR?.trim();
	const hasSibling = (options.exists ?? existsSync)(join(selfDir, "host-manifest.json"));
	if (env.DRONE_NSH_PACKAGED === "1" || explicitBundleDir || hasSibling) {
		const bundleDir = explicitBundleDir ? resolve(explicitBundleDir) : selfDir;
		return {
			mode: "packaged",
			bundleDir,
			manifestPath: join(bundleDir, "host-manifest.json"),
			entryPath: join(bundleDir, "nsh-host.mjs"),
			extensionRoots: [
				join(bundleDir, "extension-packages", "node_modules"),
				join(bundleDir, "node_modules"),
			],
			bundledBotsDir: join(bundleDir, "harness", "agents"),
		};
	}
	const baseUrl = new URL(rawEntryUrl);
	return {
		mode: "development",
		bundleDir: null,
		manifestPath: null,
		entryPath: fileURLToPath(new URL("./cli.ts", baseUrl)),
		extensionRoots: ["../../../../extension-packages/node_modules", "../../../../node_modules"].map((rel) =>
			fileURLToPath(new URL(rel, baseUrl)),
		),
		bundledBotsDir: fileURLToPath(new URL("../../../harness/agents", baseUrl)),
	};
}

export function readHostManifest(manifestPath: string): HostManifest {
	assertRegularEntry(manifestPath, "file", "Host manifest");
	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(manifestPath, "utf8"));
	} catch {
		failRuntime("Host manifest is not valid JSON");
	}
	if (!parsed || typeof parsed !== "object") failRuntime("Host manifest must be an object");
	const record = parsed as Record<string, unknown>;
	if (
		record.schemaVersion !== 1 ||
		record.entry !== "nsh-host.mjs" ||
		typeof record.entrySha256 !== "string" ||
		!SHA256_RE.test(record.entrySha256) ||
		typeof record.builtAt !== "string" ||
		!record.builtAt.trim() ||
		!record.agents ||
		typeof record.agents !== "object" ||
		Array.isArray(record.agents)
	)
		failRuntime("Host manifest schema is invalid");
	const agents: Record<string, string> = {};
	for (const [name, digest] of Object.entries(record.agents as Record<string, unknown>)) {
		if (!SAFE_ENTRY_RE.test(name) || typeof digest !== "string" || !SHA256_RE.test(digest))
			failRuntime(`Host manifest agent digest is invalid: ${name}`);
		agents[name] = digest.toLowerCase();
	}
	return {
		schemaVersion: 1,
		entry: record.entry,
		entrySha256: record.entrySha256.toLowerCase(),
		agents,
		builtAt: record.builtAt,
	};
}

interface VerifiedIntegrityRecord {
	readonly mode: HostRuntimeMode;
	readonly entryPath: string;
	readonly entrySha256: string | null;
	readonly skippedHashes: boolean;
}
const verifiedIntegrity = new WeakMap<HostIntegrityResult, VerifiedIntegrityRecord>();
const envExpectedSha256 = () =>
	Object.hasOwn(process.env, "DRONE_NSH_HOST_SHA256")
		? (process.env.DRONE_NSH_HOST_SHA256?.trim() ?? "")
		: undefined;
function freezeIntegrity(result: HostIntegrityResult): HostIntegrityResult {
	if (result.manifest) Object.freeze(Object.freeze(result.manifest).agents);
	return Object.freeze(result);
}
function markVerified(result: HostIntegrityResult, rec: VerifiedIntegrityRecord): HostIntegrityResult {
	const frozen = freezeIntegrity(result);
	verifiedIntegrity.set(frozen, rec);
	return frozen;
}
export function isVerifiedHostIntegrity(
	result: HostIntegrityResult | undefined,
	expected: Omit<HostIntegrityOptions, "read"> = {},
): boolean {
	const rec = result ? verifiedIntegrity.get(result) : undefined;
	if (!rec) return false;
	const layout = resolveHostLayout({ entryUrl: expected.entryUrl });
	const mode = expected.mode ?? layout.mode;
	if (rec.mode !== mode || rec.skippedHashes !== (mode === "development" && skipHashes)) return false;
	const bundleDir = expected.bundleDir ?? layout.bundleDir;
	const entryPath =
		mode === "packaged" ? (bundleDir ? join(bundleDir, "nsh-host.mjs") : null) : layout.entryPath;
	if (!entryPath || !sameFilePath(rec.entryPath, entryPath, process.platform)) return false;
	const wantSha = expected.expectedSha256 ?? envExpectedSha256();
	return wantSha === undefined || (rec.entrySha256 !== null && sha256Equal(rec.entrySha256, wantSha));
}
export function consumeVerifiedHostIntegrity(
	result: HostIntegrityResult | undefined,
	expected?: Omit<HostIntegrityOptions, "read">,
): boolean {
	if (!result || !isVerifiedHostIntegrity(result, expected)) return false;
	verifiedIntegrity.delete(result);
	return true;
}

export function assertHostIntegrity(
	readOrOptions?: ((url: URL) => Buffer) | HostIntegrityOptions,
): HostIntegrityResult {
	const options: HostIntegrityOptions =
		typeof readOrOptions === "function"
			? { mode: "development", read: readOrOptions }
			: (readOrOptions ?? {});
	const layout = resolveHostLayout({ entryUrl: options.entryUrl });
	const mode = options.mode ?? layout.mode;

	if (mode === "packaged") {
		const bundleDir = options.bundleDir ?? layout.bundleDir;
		if (!bundleDir) failRuntime("Packaged host bundle directory is required");
		assertRegularEntry(bundleDir, "dir", "Host bundle directory");
		const manifest = readHostManifest(join(bundleDir, "host-manifest.json"));
		const entryPath = join(bundleDir, manifest.entry);
		assertRegularEntry(entryPath, "file", "Host entry");
		const actualSha256 = createHash("sha256").update(readFileSync(entryPath)).digest("hex");
		if (!sha256Equal(actualSha256, manifest.entrySha256))
			failRuntime("Host entry SHA-256 mismatch against host-manifest.json");
		const expectedSha256 = options.expectedSha256 ?? envExpectedSha256();
		if (expectedSha256 !== undefined && !sha256Equal(actualSha256, expectedSha256))
			failRuntime("Host entry SHA-256 mismatch against DRONE_NSH_HOST_SHA256");
		return markVerified(
			{ mode: "packaged", entrySha256: actualSha256, manifest },
			{ mode: "packaged", entryPath, entrySha256: actualSha256, skippedHashes: false },
		);
	}

	if (skipHashes && !options.read) {
		process.stderr.write("[nsh-host] development only, skipping entry SHA-256 checks\n");
		return markVerified(
			{ mode: "development", entrySha256: null, manifest: null },
			{ mode: "development", entryPath: layout.entryPath, entrySha256: null, skippedHashes: true },
		);
	}
	const read = options.read ?? readFileSync;
	for (const [url, digest] of devManifest) {
		const actual = createHash("sha256").update(read(url)).digest("hex");
		if (!sha256Equal(actual, digest)) failRuntime("Host entry SHA-256 mismatch");
	}
	const result: HostIntegrityResult = { mode: "development", entrySha256: activeDevEntrySha, manifest: null };
	return options.read
		? freezeIntegrity(result)
		: markVerified(result, {
				mode: "development",
				entryPath: layout.entryPath,
				entrySha256: activeDevEntrySha,
				skippedHashes: false,
			});
}

const allowed = new Set(
	"HOME USER LOGNAME TMPDIR LANG LC_ALL LC_CTYPE TZ USERPROFILE SystemRoot ComSpec TEMP TMP APPDATA LOCALAPPDATA HOMEDRIVE HOMEPATH PATHEXT".split(
		" ",
	),
);
const allowedLower = new Set([...allowed].map((key) => key.toLowerCase()));

function buildSafePath(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string {
	if (platform !== "win32") return "/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin:/usr/local/bin";
	const rawRoot = getEnv(env, "SystemRoot", platform)?.trim();
	const root = rawRoot && WIN_SYSTEM_ROOT_RE.test(rawRoot) ? rawRoot.replace(/\\+$/, "") : "C:\\Windows";
	return `${root}\\System32;${root};${root}\\System32\\Wbem;${root}\\System32\\WindowsPowerShell\\v1.0`;
}

const INSTALL_METHODS = new Set(["homebrew-cask", "dmg-portable", "windows-portable", "dev"]);

function shouldKeepUpdateEnv(
	key: string,
	value: string | undefined,
	loopback: boolean,
	mode: HostRuntimeMode,
): boolean {
	const trimmed = value?.trim();
	if (!trimmed) return false;
	if (key === "DRONE_SAFE_MODE") return trimmed === "1";
	if (key === "DRONE_SHELL_VERSION") return /^v?\d+\.\d+\.\d+/.test(trimmed);
	if (key === "DRONE_INSTALL_METHOD") return INSTALL_METHODS.has(trimmed);
	if (key === "DRONE_ACTIVE_HOT_SLOT") return SAFE_ENTRY_RE.test(trimmed) && !trimmed.includes("..");
	if (key === "DRONE_NSH_HOST_SHA256") return /^[0-9a-f]{64}$/i.test(trimmed);
	if (key === "DRONE_NSH_UI_DIR" || key === "DRONE_APP_EXEC_PATH") {
		if (trimmed.startsWith("\\\\") || trimmed.startsWith("//")) return false;
		const abs = isAbsolute(trimmed) || /^[A-Za-z]:[\\/]/.test(trimmed);
		return abs && !trimmed.includes("\0") && !trimmed.includes("\r") && !trimmed.includes("\n");
	}
	if (mode !== "development") return false;
	if (key === "DRONE_UPDATE_STATE_DIR") return true;
	if (key === "DRONE_UPDATE_BASE_URL" || key === "DRONE_UPDATE_PUBLIC_KEY_PEM") return loopback;
	return key === "DRONE_HOMEBREW_TEST_BIN";
}

function sanitizeEnv(env: NodeJS.ProcessEnv, platform: NodeJS.Platform, mode: HostRuntimeMode): void {
	const loopback = isLoopbackUpdateBaseUrl(getEnv(env, "DRONE_UPDATE_BASE_URL", platform));
	for (const key of Object.keys(env)) {
		const keepBase = platform === "win32" ? allowedLower.has(key.toLowerCase()) : allowed.has(key);
		const normalizedKey = platform === "win32" ? key.toUpperCase() : key;
		if (!keepBase && !shouldKeepUpdateEnv(normalizedKey, env[key], loopback, mode)) delete env[key];
	}
	env.PATH = buildSafePath(env, platform);
}

// Node separates the script path from execArgv. Pin both to this installation.
export function assertSecureNodeRuntime(options: HardeningCheckOptions = {}): void {
	const env = options.env ?? process.env;
	const flags = options.execArgv ?? process.execArgv;
	const entry = options.entry ?? process.argv[1];
	const platform = options.platform ?? process.platform;
	const layout = resolveHostLayout({ env, entryUrl: options.entryUrl });
	const mode = options.mode ?? layout.mode;
	const nodeOptions = getEnv(env, "NODE_OPTIONS", platform)?.trim();
	sanitizeEnv(env, platform, mode);

	if (nodeOptions || !entry) failRuntime("Unexpected Node runtime or entry");

	if (mode === "packaged") {
		const bundleDir = options.bundleDir ?? layout.bundleDir;
		if (!bundleDir || flags.length !== 1 || flags[0] !== "--disable-sigusr1")
			failRuntime("Unexpected packaged Node runtime flags");
		assertRegularEntry(bundleDir, "dir", "Host bundle directory");
		const manifest = readHostManifest(join(bundleDir, "host-manifest.json"));
		const expectedEntry = join(bundleDir, manifest.entry);
		assertRegularEntry(entry, "file", "Host entry");
		if (!sameFilePath(entry, expectedEntry, platform))
			failRuntime("Packaged host entry does not match bundle manifest");
		return;
	}

	// The existing POSIX launcher passes an absolute path. Drive letters are URL schemes in --import.
	const validPreload =
		flags[2] === preload.href || (platform !== "win32" && flags[2] === fileURLToPath(preload));
	if (
		flags.length !== 3 ||
		flags[0] !== "--disable-sigusr1" ||
		flags[1] !== "--import" ||
		!validPreload ||
		!sameFilePath(entry, fileURLToPath(devEntryUrl), platform)
	)
		failRuntime("Unexpected Node runtime or entry");
}

function safeErrorText(error: unknown): string {
	try {
		if (error instanceof Error) return typeof error.message === "string" ? error.message : "Unknown error";
		if (error === null || error === undefined) return "Unknown error";
		if (typeof error === "string") return error;
		if (typeof error === "symbol") return error.description ? `Symbol(${error.description})` : "Symbol";
		return String(error);
	} catch {
		return "Unknown error";
	}
}

export function sanitizeErrorMessage(error: unknown): string {
	const text = redactSecrets(safeErrorText(error), undefined, REDACTED, { highEntropy: false });
	return text.length > 2048 ? `${text.slice(0, 2045)}...` : text;
}
