import { type ChildProcess, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { atomicWriteFile } from "../atomic-write";

export const ANTIGRAVITY_PROVIDER_ID = "antigravity";
export const LEGACY_ANTIGRAVITY_PROVIDER_ID = "google-antigravity";
export const DRONE_AGY_CLI_LOGIN_MARKER = "agy-local";

export function normalizeAntigravityProviderId(providerId: string): string {
	const trimmed = providerId.trim();
	return trimmed === LEGACY_ANTIGRAVITY_PROVIDER_ID ? ANTIGRAVITY_PROVIDER_ID : trimmed;
}
const OAUTH_CALLBACK_URL = "https://antigravity.google/oauth-callback";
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
	notify?: (event: { type: "progress"; message: string } | { type: "auth_url"; url: string }) => void;
	prompt?: (options: { message: string; placeholder?: string }) => Promise<string>;
}

export interface AntigravityCliLoginOptions {
	agyBin: string;
	agentDir: string;
	interaction: AntigravityCliLoginInteraction;
	baseEnv?: NodeJS.ProcessEnv;
	platform?: NodeJS.Platform;
	spawnFn?: typeof spawn;
	timeoutMs?: number;
}

/** Isolated Drone-owned Antigravity storage under `<agentDir>/drone/antigravity` (never touches `~/.gemini/antigravity-cli`). */
export function droneAntigravityDirs(agentDir: string): DroneAntigravityDirs {
	const root = join(agentDir, "drone", "antigravity");
	const geminiDir = join(root, ".gemini");
	return {
		root,
		geminiDir,
		appDataDir: join(geminiDir, APP_DATA_SUBDIR),
	};
}

/** Build isolated env for `agy login --no-browser` using file storage only (zero macOS Keychain access). */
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
		const info = statSync(filePath);
		if (!info.isFile() || info.size === 0 || info.size > 256 * 1024) return false;
		const raw = readFileSync(filePath, "utf8").trim();
		return raw.length > 0 && JSON.parse(raw) !== null;
	} catch {
		return false;
	}
}

function hasTokensInDir(dir: string): boolean {
	for (const name of TOKEN_FILES) {
		if (isNonEmptyJsonFile(join(dir, name))) return true;
	}
	return false;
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

/** Extract and validate the Google OAuth URL printed by `agy login --no-browser` (Orca protocol). */
export function extractAntigravityLoginUrl(line: string): string | null {
	const trimmed = line.trim();
	if (!trimmed || trimmed.length > MAX_URL_LEN || /\s/u.test(trimmed)) return null;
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
		parsed.origin !== "https://accounts.google.com" ||
		!ALLOWED_AUTH_PATHS.has(parsed.pathname) ||
		parsed.username ||
		parsed.password ||
		parsed.hash ||
		singleParam("response_type") !== "code" ||
		singleParam("redirect_uri") !== OAUTH_CALLBACK_URL ||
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

/** Map `agy login --no-browser` stderr/stdout diagnostics to clear user-facing errors. */
export function formatAntigravityCliLoginError(output: string): string {
	if (output.includes("SUBSCRIPTION_REQUIRED")) {
		return "当前 Google 账号未开通可用的 Antigravity 订阅，请更换账号重试。";
	}
	if (/onboarding failed|ineligible/iu.test(output)) {
		return "该 Google 账号暂不支持使用 Antigravity（Onboarding 未通过），请换用其他账号登录。";
	}
	if (/invalid_grant/iu.test(output)) {
		return "Google 未接受该授权码（可能已过期或重复使用），请重新点击登录获取新链接。";
	}
	if (/access_denied|denied access|cancelled/iu.test(output)) {
		return "Google 授权未获批准或已取消，请重新登录。";
	}
	return "Google Antigravity 登录未完成，请重新点击登录并粘贴完整授权码或回调链接。";
}

export function antigravityCredentialPaths(agentDir: string): string[] {
	const { root, geminiDir, appDataDir } = droneAntigravityDirs(agentDir);
	const legacyAppDataDir = join(root, "app-data");
	return [
		...TOKEN_FILES.map((name) => join(appDataDir, name)),
		...TOKEN_FILES.map((name) => join(legacyAppDataDir, name)),
		join(geminiDir, "oauth_creds.json"),
	];
}
export async function clearDroneAgyLogin(agentDir: string) {
	await Promise.all(antigravityCredentialPaths(agentDir).map((file) => rm(file, { force: true })));
	if (hasDroneAgyLogin(agentDir)) throw Error("Antigravity 凭据清理失败");
}

async function stashDroneTokens(agentDir: string): Promise<() => Promise<void>> {
	const targets = antigravityCredentialPaths(agentDir);
	const backups: Array<{ path: string; data: Buffer }> = [];
	for (const target of targets) {
		if (!existsSync(target)) continue;
		backups.push({ path: target, data: await readFile(target) });
		await rm(target, { force: true });
	}
	return async () => {
		for (const item of backups) {
			if (!existsSync(item.path)) {
				await atomicWriteFile(item.path, item.data, { mode: 0o600, dirMode: 0o700 });
			}
		}
	};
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
				interaction.notify?.({ type: "auth_url", url: authUrl });
				void promptAndSubmitCode(child, interaction, controller.signal).catch((err: unknown) => {
					onPromptError(err);
					controller.abort();
				});
			}
		};
	};
	child.stdout?.on("data", makeStreamHandler());
	child.stderr?.on("data", makeStreamHandler());
	return { getOutput: () => output };
}

const WIN_CMD_META_RE = /[&|<>^%!;"'`]/;
const DEFAULT_WIN_COMSPEC = "C:\\Windows\\System32\\cmd.exe";

function hasAsciiControlChar(value: string): boolean {
	for (let i = 0; i < value.length; i += 1) {
		const code = value.charCodeAt(i);
		if (code <= 0x1f || code === 0x7f) return true;
	}
	return false;
}

function resolveSafeComSpec(env: NodeJS.ProcessEnv): string {
	const raw = env.ComSpec?.trim();
	if (!raw || hasAsciiControlChar(raw) || WIN_CMD_META_RE.test(raw)) return DEFAULT_WIN_COMSPEC;
	if (!/^[a-z]:\\.+\\cmd\.exe$/i.test(raw)) return DEFAULT_WIN_COMSPEC;
	return raw;
}

export function buildLoginSpawnSpec(agyBin: string, platform: NodeJS.Platform, env: NodeJS.ProcessEnv) {
	if (!agyBin || hasAsciiControlChar(agyBin)) {
		throw new Error("Unsafe Windows command wrapper path");
	}
	const isWinCmd = platform === "win32" && /\.(?:cmd|bat)$/iu.test(agyBin);
	if (isWinCmd && WIN_CMD_META_RE.test(agyBin)) {
		throw new Error("Unsafe Windows command wrapper path");
	}
	return {
		cmd: isWinCmd ? resolveSafeComSpec(env) : agyBin,
		args: isWinCmd ? ["/d", "/s", "/c", `"${agyBin}" login --no-browser`] : ["login", "--no-browser"],
		options: {
			env,
			stdio: ["pipe", "pipe", "pipe"] as ["pipe", "pipe", "pipe"],
			...(platform === "win32" ? { windowsHide: true } : {}),
			...(isWinCmd ? { windowsVerbatimArguments: true } : {}),
		},
	};
}

/**
 * Orca-aligned interactive Google OAuth login via `agy login --no-browser` in Drone's isolated storage directory.
 * Avoids broken loopback `BROWSER` interception and never touches macOS Keychain or `~/.gemini/antigravity-cli`.
 */
export async function runAntigravityCliLogin(options: AntigravityCliLoginOptions) {
	const { agyBin, agentDir, interaction, timeoutMs = LOGIN_TIMEOUT_MS } = options;
	if (interaction.signal?.aborted) throw new Error("Login cancelled");
	const platform = options.platform ?? process.platform;
	const env = {
		...buildDroneAgyEnv(options.baseEnv ?? process.env, agentDir),
		BROWSER: platform === "win32" ? "" : "/usr/bin/true",
	};
	const spec = buildLoginSpawnSpec(agyBin, platform, env);
	const { root, geminiDir, appDataDir } = droneAntigravityDirs(agentDir);
	mkdirSync(root, { recursive: true, mode: 0o700 });
	chmodSync(root, 0o700);
	mkdirSync(geminiDir, { recursive: true, mode: 0o700 });
	mkdirSync(appDataDir, { recursive: true, mode: 0o700 });
	const restore = await stashDroneTokens(agentDir);
	const controller = new AbortController();
	const onExternalAbort = () => controller.abort();
	interaction.signal?.addEventListener("abort", onExternalAbort, { once: true });
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	const child = (options.spawnFn ?? spawn)(spec.cmd, spec.args, spec.options);
	child.stdin?.on("error", () => undefined);
	const killChild = () => {
		if (!child.killed) child.kill("SIGTERM");
	};
	controller.signal.addEventListener("abort", killChild, { once: true });

	try {
		interaction.notify?.({ type: "progress", message: "正在启动 Antigravity Google 登录授权…" });
		let promptError: unknown = null;
		const reader = attachLoginOutputReader(child, interaction, controller, (err) => {
			promptError = err;
		});

		const exitCode = await new Promise<number | null>((resolveCode, rejectCode) => {
			child.once("error", rejectCode);
			child.once("close", resolveCode);
		});
		if (promptError) throw promptError;
		if (interaction.signal?.aborted) throw new Error("Login cancelled");
		if (controller.signal.aborted) throw new Error("Antigravity 登录超时，请重试。");
		if (exitCode !== 0) throw new Error(formatAntigravityCliLoginError(reader.getOutput()));
		for (const file of [
			join(geminiDir, "oauth_creds.json"),
			...TOKEN_FILES.map((name) => join(appDataDir, name)),
		]) {
			if (existsSync(file)) chmodSync(file, 0o600);
		}
		if (!hasDroneAgyLogin(agentDir)) throw Error("agy 未保存登录凭据，请重新登录。");
		return {
			type: "oauth" as const,
			access: DRONE_AGY_CLI_LOGIN_MARKER,
			refresh: DRONE_AGY_CLI_LOGIN_MARKER,
			expires: Number.MAX_SAFE_INTEGER,
		};
	} catch (error) {
		await restore();
		throw error;
	} finally {
		clearTimeout(timer);
		controller.signal.removeEventListener("abort", killChild);
		interaction.signal?.removeEventListener("abort", onExternalAbort);
		controller.abort();
		killChild();
	}
}
