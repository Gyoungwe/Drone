import { createHash, timingSafeEqual } from "node:crypto";
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { NshHostError } from "./types";

const SECRET_PATTERNS: readonly RegExp[] = [
	/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi,
	/\bBasic\s+[A-Za-z0-9+/=]+/gi,
	/(?<![A-Za-z0-9])(?:sk|pk|rk)-[A-Za-z0-9_-]{12,}\b/g,
	/(?<![A-Za-z0-9])ya29\.[A-Za-z0-9._-]+\b/g,
	/(?<![A-Za-z0-9])1\/\/[A-Za-z0-9._-]{10,}\b/g,
	/(?<![A-Za-z0-9])AIza[0-9A-Za-z_-]{20,}\b/g,
	/(?<![A-Za-z0-9])(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g,
	/(?<![A-Za-z0-9])github_pat_[A-Za-z0-9_]{10,}\b/g,
	/(?<![A-Za-z0-9])xox[bpas]-[A-Za-z0-9-]{8,}\b/g,
	/(?<![A-Za-z0-9])eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
	/\b(?:[a-z0-9_-]*?(?:api[_-]?key|token|secret|password)|authorization)["']?\s*[:=]\s*["']?[^\s"',;}{]+["']?/gi,
	/([a-z][a-z0-9+.-]*:\/\/)[^/\s@]+@/gi,
];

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

// Keep these pins in sync with the native pre-spawn manifest in development mode.
const DEV_ENTRY_SHA256 = "54930b81b50b86050113fb1ebb52324a8789bf68ff9c3d2e28d7e00e561fb167";
const DEV_PRELOAD_SHA256 = "11e95e8927697942853bc80599c990c000be9a0000156043d5fe920e1f9dabfc";
const devManifest = [
	[devEntryUrl, DEV_ENTRY_SHA256],
	[preload, DEV_PRELOAD_SHA256],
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

function assertRegularFile(filePath: string, label: string): void {
	let st: ReturnType<typeof lstatSync>;
	try {
		st = lstatSync(filePath);
	} catch {
		throw new NshHostError("INSECURE_RUNTIME", `${label} is missing: ${filePath}`);
	}
	if (st.isSymbolicLink() || !st.isFile()) {
		throw new NshHostError("INSECURE_RUNTIME", `${label} must be a non-symlink regular file`);
	}
}

function assertRegularDir(dirPath: string, label: string): void {
	let st: ReturnType<typeof lstatSync>;
	try {
		st = lstatSync(dirPath);
	} catch {
		throw new NshHostError("INSECURE_RUNTIME", `${label} is missing: ${dirPath}`);
	}
	if (st.isSymbolicLink() || !st.isDirectory()) {
		throw new NshHostError("INSECURE_RUNTIME", `${label} must be a non-symlink directory`);
	}
}

function sameFilePath(actualPath: string, expectedPath: string, platform: NodeJS.Platform): boolean {
	const normalize = (p: string): string => {
		let resolved: string;
		try {
			resolved = realpathSync(p);
		} catch {
			resolved = resolve(p);
		}
		return platform === "win32" ? resolved.toLowerCase() : resolved;
	};
	return normalize(actualPath) === normalize(expectedPath);
}

export function resolveHostLayout(options: ResolveHostLayoutOptions = {}): HostLayout {
	const env = options.env ?? process.env;
	const checkExists = options.exists ?? existsSync;
	const rawEntryUrl = options.entryUrl ?? import.meta.url;
	const selfPath = fileURLToPath(rawEntryUrl);
	const selfDir = dirname(selfPath);
	const explicitBundleDir = env.DRONE_NSH_HOST_BUNDLE_DIR?.trim();
	const hasSiblingManifest = checkExists(join(selfDir, "host-manifest.json"));
	const isPackaged = env.DRONE_NSH_PACKAGED === "1" || Boolean(explicitBundleDir) || hasSiblingManifest;

	if (isPackaged) {
		const bundleDir = explicitBundleDir ? resolve(explicitBundleDir) : selfDir;
		const manifestPath = join(bundleDir, "host-manifest.json");
		return {
			mode: "packaged",
			bundleDir,
			manifestPath,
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
		extensionRoots: ["../../../desktop/extension-packages/node_modules", "../../../../node_modules"].map(
			(rel) => fileURLToPath(new URL(rel, baseUrl)),
		),
		bundledBotsDir: fileURLToPath(new URL("../../../harness/agents", baseUrl)),
	};
}

export function readHostManifest(manifestPath: string): HostManifest {
	assertRegularFile(manifestPath, "Host manifest");
	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(manifestPath, "utf8"));
	} catch {
		throw new NshHostError("INSECURE_RUNTIME", "Host manifest is not valid JSON");
	}
	if (!parsed || typeof parsed !== "object") {
		throw new NshHostError("INSECURE_RUNTIME", "Host manifest must be an object");
	}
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
	) {
		throw new NshHostError("INSECURE_RUNTIME", "Host manifest schema is invalid");
	}
	const agents: Record<string, string> = {};
	for (const [name, digest] of Object.entries(record.agents as Record<string, unknown>)) {
		if (!SAFE_ENTRY_RE.test(name) || typeof digest !== "string" || !SHA256_RE.test(digest)) {
			throw new NshHostError("INSECURE_RUNTIME", `Host manifest agent digest is invalid: ${name}`);
		}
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
		if (!bundleDir) {
			throw new NshHostError("INSECURE_RUNTIME", "Packaged host bundle directory is required");
		}
		assertRegularDir(bundleDir, "Host bundle directory");
		const manifest = readHostManifest(join(bundleDir, "host-manifest.json"));
		const entryPath = join(bundleDir, manifest.entry);
		assertRegularFile(entryPath, "Host entry");
		const actualSha256 = createHash("sha256").update(readFileSync(entryPath)).digest("hex");
		if (!sha256Equal(actualSha256, manifest.entrySha256)) {
			throw new NshHostError("INSECURE_RUNTIME", "Host entry SHA-256 mismatch against host-manifest.json");
		}
		if (options.expectedSha256 !== undefined && !sha256Equal(actualSha256, options.expectedSha256)) {
			throw new NshHostError("INSECURE_RUNTIME", "Host entry SHA-256 mismatch against DRONE_NSH_HOST_SHA256");
		}
		return { mode: "packaged", entrySha256: actualSha256, manifest };
	}

	if (skipHashes && !options.read) {
		process.stderr.write("[nsh-host] development only, skipping entry SHA-256 checks\n");
		return { mode: "development", entrySha256: null, manifest: null };
	}
	const read = options.read ?? readFileSync;
	for (const [url, digest] of devManifest) {
		const actual = createHash("sha256").update(read(url)).digest("hex");
		if (!sha256Equal(actual, digest)) {
			throw new NshHostError("INSECURE_RUNTIME", "Host entry SHA-256 mismatch");
		}
	}
	return { mode: "development", entrySha256: DEV_ENTRY_SHA256, manifest: null };
}

const allowed = new Set([
	"HOME",
	"USER",
	"LOGNAME",
	"TMPDIR",
	"LANG",
	"LC_ALL",
	"LC_CTYPE",
	"TZ",
	"USERPROFILE",
	"SystemRoot",
	"ComSpec",
	"TEMP",
	"TMP",
	"APPDATA",
	"LOCALAPPDATA",
	"HOMEDRIVE",
	"HOMEPATH",
	"PATHEXT",
]);
const allowedLower = new Set([...allowed].map((key) => key.toLowerCase()));

function buildSafePath(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string {
	if (platform !== "win32") {
		return "/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin";
	}
	const rawRoot = Object.entries(env)
		.find(([k]) => k.toLowerCase() === "systemroot")?.[1]
		?.trim();
	const systemRoot =
		rawRoot && WIN_SYSTEM_ROOT_RE.test(rawRoot) ? rawRoot.replace(/\\+$/, "") : "C:\\Windows";
	return [
		`${systemRoot}\\System32`,
		systemRoot,
		`${systemRoot}\\System32\\Wbem`,
		`${systemRoot}\\System32\\WindowsPowerShell\\v1.0`,
	].join(";");
}

function sanitizeEnv(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): void {
	for (const key of Object.keys(env)) {
		const keep = platform === "win32" ? allowedLower.has(key.toLowerCase()) : allowed.has(key);
		if (!keep) delete env[key];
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
	const nodeOptions = (
		platform === "win32"
			? Object.entries(env).find(([k]) => k.toLowerCase() === "node_options")?.[1]
			: env.NODE_OPTIONS
	)?.trim();
	sanitizeEnv(env, platform);

	if (nodeOptions || !entry) {
		throw new NshHostError("INSECURE_RUNTIME", "Unexpected Node runtime or entry");
	}

	if (mode === "packaged") {
		const bundleDir = options.bundleDir ?? layout.bundleDir;
		if (!bundleDir || flags.length !== 1 || flags[0] !== "--disable-sigusr1") {
			throw new NshHostError("INSECURE_RUNTIME", "Unexpected packaged Node runtime flags");
		}
		assertRegularDir(bundleDir, "Host bundle directory");
		const manifest = readHostManifest(join(bundleDir, "host-manifest.json"));
		const expectedEntry = join(bundleDir, manifest.entry);
		assertRegularFile(entry, "Host entry");
		if (!sameFilePath(entry, expectedEntry, platform)) {
			throw new NshHostError("INSECURE_RUNTIME", "Packaged host entry does not match bundle manifest");
		}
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
	) {
		throw new NshHostError("INSECURE_RUNTIME", "Unexpected Node runtime or entry");
	}
}

function safeErrorText(error: unknown): string {
	try {
		if (error instanceof Error) {
			return typeof error.message === "string" ? error.message : "Unknown error";
		}
		if (error === null || error === undefined) return "Unknown error";
		if (typeof error === "string") return error;
		if (typeof error === "symbol") return error.description ? `Symbol(${error.description})` : "Symbol";
		return String(error);
	} catch {
		return "Unknown error";
	}
}

export function sanitizeErrorMessage(error: unknown): string {
	let text = safeErrorText(error);
	for (const pattern of SECRET_PATTERNS) {
		text = pattern.source.includes(":\\/\\/")
			? text.replace(pattern, "$1[REDACTED]@")
			: text.replace(pattern, "[REDACTED]");
	}
	return text.length > 2048 ? `${text.slice(0, 2045)}...` : text;
}
