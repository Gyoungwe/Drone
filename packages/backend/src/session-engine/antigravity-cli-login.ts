import { AsyncLocalStorage } from "node:async_hooks";
import { type ChildProcess, spawn } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
	assertSafeIsolatedDir,
	awaitLoginChild,
	buildAgySpawnSpec,
	chmodIsolatedRegularFiles,
	formatAntigravityCliLoginError,
	hasControlChar,
	isAntigravityAuthErrorOutput,
	killAgyProcessTree,
	listAgyAuthCacheFiles,
	runBestEffortAgyLogout,
	safeUnlinkIsolatedFile,
} from "./antigravity-cli-helpers";

export { formatAntigravityCliLoginError, isAntigravityAuthErrorOutput };

export const ANTIGRAVITY_PROVIDER_ID = "antigravity";
export const LEGACY_ANTIGRAVITY_PROVIDER_ID = "google-antigravity";
export const DRONE_AGY_CLI_LOGIN_MARKER = "agy-local";

export function normalizeAntigravityProviderId(providerId: string): string {
	const trimmed = providerId.trim();
	return trimmed === LEGACY_ANTIGRAVITY_PROVIDER_ID ? ANTIGRAVITY_PROVIDER_ID : trimmed;
}

const OAUTH_CALLBACK_URL = "https://antigravity.google/oauth-callback";
const LOOPBACK_AUTHORITY_RE = /^http:\/\/(localhost|127\.0\.0\.1):([1-9]\d{0,4})(?:[/?#]|$)/i;
const antigravityLoginOptionsStore = new AsyncLocalStorage<{ manualCallback?: boolean }>();

export function runWithAntigravityLoginOptions<T>(
	options: { manualCallback?: boolean } | undefined,
	fn: () => Promise<T>,
): Promise<T> {
	return antigravityLoginOptionsStore.run({ manualCallback: options?.manualCallback }, fn);
}

export function readAmbientAntigravityNoBrowser(): boolean | undefined {
	return antigravityLoginOptionsStore.getStore()?.manualCallback;
}
const ALLOWED_AUTH_PATHS = new Set(["/o/oauth2/auth", "/o/oauth2/v2/auth"]);
const MAX_URL_LEN = 16_384;
const LOGIN_TIMEOUT_MS = 5 * 60_000;
const APP_DATA_SUBDIR = "antigravity-cli";
const TOKEN_FILES = [
	"antigravity-oauth-token",
	"antigravity-oauth-token-unified",
	"antigravity-oauth-token-unified-session",
	"acp_token.json",
	join("cache", "acp-auth-state.json"),
	join("cache", "onboarding.json"),
] as const;

export interface DroneAntigravityDirs {
	root: string;
	geminiDir: string;
	appDataDir: string;
}

export interface AntigravityCliLoginInteraction {
	signal?: AbortSignal;
	notify?: (
		event: { type: "progress"; message: string } | { type: "auth_url"; url: string; nativeBrowser?: boolean },
	) => void;
	prompt?: (options: { message: string; placeholder?: string }) => Promise<string>;
}

export interface AntigravityCliLoginOptions {
	agyBin: string;
	agentDir: string;
	interaction: AntigravityCliLoginInteraction;
	noBrowser?: boolean;
	baseEnv?: NodeJS.ProcessEnv;
	platform?: NodeJS.Platform;
	spawnFn?: typeof spawn;
	timeoutMs?: number;
}

export interface ClearDroneAgyLoginOptions {
	runCliLogout?: boolean;
	agyBin?: string | null;
	baseEnv?: NodeJS.ProcessEnv;
	platform?: NodeJS.Platform;
	signal?: AbortSignal;
	spawnFn?: typeof spawn;
	timeoutMs?: number;
}

/** Isolated Drone-owned Antigravity storage under `<agentDir>/drone/antigravity` (never touches `~/.gemini/antigravity-cli`). */
export function droneAntigravityDirs(agentDir: string): DroneAntigravityDirs {
	const root = join(agentDir, "drone", "antigravity");
	const geminiDir = join(root, ".gemini");
	return { root, geminiDir, appDataDir: join(geminiDir, APP_DATA_SUBDIR) };
}

/** Build isolated env for `agy` using file storage only (zero macOS Keychain access). */
export function buildDroneAgyEnv(baseEnv: NodeJS.ProcessEnv, agentDir: string): NodeJS.ProcessEnv {
	const { root, geminiDir, appDataDir } = droneAntigravityDirs(agentDir);
	const legacyAppDataDir = join(root, "app-data");
	const effectiveAppDataDir =
		!hasTokensInDir(appDataDir) && hasTokensInDir(legacyAppDataDir) ? legacyAppDataDir : appDataDir;
	return {
		...baseEnv,
		HOME: root,
		USERPROFILE: root,
		GEMINI_HOME: geminiDir,
		ANTIGRAVITY_APP_DATA_DIR: effectiveAppDataDir,
		AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
		AGY_CLI_DISABLE_AUTO_UPDATE: "1",
	};
}

function isNonEmptyJsonFile(filePath: string): boolean {
	try {
		if (!existsSync(filePath)) return false;
		const info = lstatSync(filePath);
		if (!info.isFile() || info.size === 0 || info.size > 256 * 1024) return false;
		const raw = readFileSync(filePath, "utf8").trim();
		return raw.length > 0 && JSON.parse(raw) !== null;
	} catch {
		return false;
	}
}

function hasTokensInDir(dir: string): boolean {
	return TOKEN_FILES.some((name) => isNonEmptyJsonFile(join(dir, name)));
}

/** Whether Drone's isolated Antigravity directory holds a persisted OAuth login state. */
export function hasDroneAgyLogin(agentDir: string): boolean {
	const { root, geminiDir, appDataDir } = droneAntigravityDirs(agentDir);
	return (
		hasTokensInDir(appDataDir) ||
		hasTokensInDir(join(root, "app-data")) ||
		isNonEmptyJsonFile(join(geminiDir, "oauth_creds.json"))
	);
}

function isAllowedAntigravityRedirectUri(raw: string): boolean {
	if (raw === OAUTH_CALLBACK_URL) return true;
	if (!raw || raw.length > 2048 || /\s/u.test(raw) || hasControlChar(raw)) return false;
	const m = LOOPBACK_AUTHORITY_RE.exec(raw);
	const port = Number(m?.[2] ?? 0);
	if (!m || !Number.isInteger(port) || port < 1 || port > 65_535) return false;
	const rawPath = raw.slice(m[0].endsWith("/") ? m[0].length - 1 : m[0].length).split(/[?#]/, 1)[0] ?? "";
	if (/\/\/|\.\.|%2e|%2f|%5c|\\/iu.test(rawPath) || !URL.canParse(raw)) return false;
	const u = new URL(raw);
	return (
		u.protocol === "http:" &&
		(u.hostname === "localhost" || u.hostname === "127.0.0.1") &&
		(u.port ? Number(u.port) : 80) === port &&
		(rawPath || "/") === u.pathname &&
		!u.username &&
		!u.password &&
		!u.search &&
		!u.hash
	);
}

/** Extract and validate the Google OAuth URL printed by `agy login`. */
export function extractAntigravityLoginUrl(line: string): string | null {
	const trimmed = line.trim();
	if (!trimmed || trimmed.length > MAX_URL_LEN || /\s/u.test(trimmed) || hasControlChar(trimmed)) {
		return null;
	}
	let parsed: URL;
	try {
		parsed = new URL(trimmed);
	} catch {
		return null;
	}
	const singleParam = (key: string) => {
		const all = parsed.searchParams.getAll(key);
		return all.length === 1 ? (all[0] ?? "") : "";
	};
	if (
		parsed.protocol !== "https:" ||
		parsed.origin !== "https://accounts.google.com" ||
		!ALLOWED_AUTH_PATHS.has(parsed.pathname) ||
		parsed.username ||
		parsed.password ||
		parsed.hash ||
		singleParam("response_type") !== "code" ||
		!isAllowedAntigravityRedirectUri(singleParam("redirect_uri")) ||
		!/^\S{1,512}$/u.test(singleParam("state"))
	) {
		return null;
	}
	return trimmed;
}

/** Validate pasted Google OAuth code or `https://antigravity.google/oauth-callback?code=...` URL. */
export function validateAntigravityCallbackInput(raw: string): string | null {
	const trimmed = raw.trim();
	if (!trimmed || trimmed.length > MAX_URL_LEN) return null;
	for (const ch of trimmed) {
		const code = ch.charCodeAt(0);
		if (code <= 0x20 || code === 0x7f) return null;
	}
	if (!URL.canParse(trimmed)) return trimmed;
	const parsed = new URL(trimmed);
	return `${parsed.origin}${parsed.pathname}` === OAUTH_CALLBACK_URL &&
		!parsed.username &&
		!parsed.password &&
		parsed.searchParams.get("code")
		? trimmed
		: null;
}

export function antigravityCredentialPaths(agentDir: string): string[] {
	const { root, geminiDir, appDataDir } = droneAntigravityDirs(agentDir);
	const legacyAppDataDir = join(root, "app-data");
	return [
		...TOKEN_FILES.map((name) => join(appDataDir, name)),
		...TOKEN_FILES.map((name) => join(legacyAppDataDir, name)),
		join(geminiDir, "oauth_creds.json"),
		join(geminiDir, "google_accounts.json"),
	];
}

export async function clearDroneAgyLogin(
	agentDir: string,
	options?: ClearDroneAgyLoginOptions,
): Promise<void> {
	if (options?.runCliLogout && options.agyBin && !options.signal?.aborted) {
		const platform = options.platform ?? process.platform;
		const env = buildDroneAgyEnv(options.baseEnv ?? process.env, agentDir);
		await runBestEffortAgyLogout({
			agyBin: options.agyBin,
			env,
			platform,
			signal: options.signal,
			spawnFn: options.spawnFn,
			timeoutMs: options.timeoutMs,
		});
	}
	const { root, appDataDir } = droneAntigravityDirs(agentDir);
	if (assertSafeIsolatedDir(root, root) === "missing") return;
	const targets = [
		...antigravityCredentialPaths(agentDir),
		...listAgyAuthCacheFiles(join(appDataDir, "cache"), root),
		...listAgyAuthCacheFiles(join(root, "app-data", "cache"), root),
	];
	await Promise.all(targets.map((file) => safeUnlinkIsolatedFile(root, file)));
	if (hasDroneAgyLogin(agentDir)) throw Error("Antigravity 凭据清理失败");
}

async function promptAndSubmitCode(
	child: ChildProcess,
	interaction: AntigravityCliLoginInteraction,
	signal: AbortSignal,
): Promise<void> {
	if (!interaction.prompt) throw new Error("Login prompt handler is unavailable");
	const rawInput = await interaction.prompt({
		message: "请粘贴 Google 授权完成后页面显示的授权码（或完整回调链接）：",
		placeholder: "4/0A... 或 https://antigravity.google/oauth-callback?code=...",
	});
	if (signal.aborted) throw new Error("Login cancelled");
	const validated = validateAntigravityCallbackInput(rawInput);
	if (!validated) {
		throw new Error("请粘贴有效的授权码或 https://antigravity.google/oauth-callback 完整链接后重试。");
	}
	interaction.notify?.({ type: "progress", message: "正在验证 Google 授权码…" });
	child.stdin?.end(`${validated}\n`);
}

function attachLoginOutputReader(
	child: ChildProcess,
	interaction: AntigravityCliLoginInteraction,
	controller: AbortController,
	noBrowser: boolean,
	onPromptError: (err: unknown) => void,
): { getOutput: () => string } {
	let output = "";
	let urlHandled = false;
	const makeStreamHandler = () => {
		let lineBuf = "";
		return (chunk: Buffer) => {
			const text = chunk.toString("utf8");
			output = (output + text).slice(-4_000);
			lineBuf += text;
			const lines = lineBuf.split(/\r?\n/u);
			lineBuf = lines.pop() ?? "";
			for (const line of lines) {
				if (urlHandled || controller.signal.aborted) continue;
				const authUrl = extractAntigravityLoginUrl(line);
				if (!authUrl) continue;
				urlHandled = true;
				interaction.notify?.({ type: "auth_url", url: authUrl, nativeBrowser: !noBrowser });
				if (noBrowser) {
					void promptAndSubmitCode(child, interaction, controller.signal).catch((err: unknown) => {
						onPromptError(err);
						controller.abort();
					});
				}
			}
		};
	};
	child.stdout?.on("data", makeStreamHandler());
	child.stderr?.on("data", makeStreamHandler());
	return { getOutput: () => output };
}

export function buildLoginSpawnSpec(
	agyBin: string,
	platform: NodeJS.Platform,
	env: NodeJS.ProcessEnv,
	options?: { noBrowser?: boolean },
) {
	return buildAgySpawnSpec(agyBin, options?.noBrowser ? ["login", "--no-browser"] : ["login"], platform, env);
}

function prepareIsolatedAgyDirs(agentDir: string): DroneAntigravityDirs {
	const dirs = droneAntigravityDirs(agentDir);
	assertSafeIsolatedDir(dirs.root, dirs.appDataDir);
	mkdirSync(dirs.root, { recursive: true, mode: 0o700 });
	chmodSync(dirs.root, 0o700);
	mkdirSync(dirs.geminiDir, { recursive: true, mode: 0o700 });
	mkdirSync(dirs.appDataDir, { recursive: true, mode: 0o700 });
	return dirs;
}

/**
 * Orca-aligned Google OAuth login via native `agy login` (browser + loopback callback).
 * Always logs out and clears isolated Drone tokens first so switching accounts never reuses stale auth.
 * Falls back to `--no-browser` paste-code mode only when `DRONE_AGY_NO_BROWSER=1` or `noBrowser: true`.
 */
export async function runAntigravityCliLogin(options: AntigravityCliLoginOptions) {
	const { agyBin, agentDir, interaction, timeoutMs = LOGIN_TIMEOUT_MS } = options;
	if (interaction.signal?.aborted) throw new Error("Login cancelled");
	const platform = options.platform ?? process.platform;
	const baseEnv = options.baseEnv ?? process.env;
	const noBrowser = options.noBrowser ?? baseEnv.DRONE_AGY_NO_BROWSER === "1";
	const env = {
		...buildDroneAgyEnv(baseEnv, agentDir),
		...(noBrowser ? { BROWSER: platform === "win32" ? "" : "/usr/bin/true" } : {}),
	};
	const spec = buildLoginSpawnSpec(agyBin, platform, env, { noBrowser });
	const { geminiDir, appDataDir } = prepareIsolatedAgyDirs(agentDir);
	await clearDroneAgyLogin(agentDir, {
		runCliLogout: true,
		agyBin,
		baseEnv,
		platform,
		signal: interaction.signal,
		spawnFn: options.spawnFn,
	});
	if (interaction.signal?.aborted) throw new Error("Login cancelled");
	const controller = new AbortController();
	const onExternalAbort = () => controller.abort();
	let timer: ReturnType<typeof setTimeout> | undefined;
	let child: ChildProcess | undefined;
	let childClosed = false;
	const killChild = () => {
		if (!child || childClosed) return;
		killAgyProcessTree(child, platform);
		child.stdin?.destroy();
	};
	try {
		interaction.signal?.addEventListener("abort", onExternalAbort, { once: true });
		timer = setTimeout(() => controller.abort(), timeoutMs);
		timer.unref?.();
		controller.signal.addEventListener("abort", killChild, { once: true });
		child = (options.spawnFn ?? spawn)(spec.cmd, spec.args, spec.options);
		child.stdin?.on("error", () => undefined);
		interaction.notify?.({ type: "progress", message: "正在启动 Antigravity Google 登录授权…" });
		let promptError: unknown = null;
		const reader = attachLoginOutputReader(child, interaction, controller, noBrowser, (err) => {
			promptError = err;
		});
		const exitCode = await awaitLoginChild(child, controller, () => {
			childClosed = true;
		});
		if (promptError) throw promptError;
		if (interaction.signal?.aborted) throw new Error("Login cancelled");
		if (controller.signal.aborted) throw new Error("Antigravity 登录超时，请重试。");
		if (exitCode !== 0) throw new Error(formatAntigravityCliLoginError(reader.getOutput()));
		chmodIsolatedRegularFiles([
			join(geminiDir, "oauth_creds.json"),
			...TOKEN_FILES.map((name) => join(appDataDir, name)),
		]);
		if (!hasDroneAgyLogin(agentDir)) throw Error("agy 未保存登录凭据，请重新登录。");
		return {
			type: "oauth" as const,
			access: DRONE_AGY_CLI_LOGIN_MARKER,
			refresh: DRONE_AGY_CLI_LOGIN_MARKER,
			expires: Number.MAX_SAFE_INTEGER,
		};
	} finally {
		if (timer) clearTimeout(timer);
		controller.signal.removeEventListener("abort", killChild);
		interaction.signal?.removeEventListener("abort", onExternalAbort);
		controller.abort();
		killChild();
	}
}
