import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { AntigravityUpdateResult, RuntimeEnvironmentStatus } from "@drone/shared";

import { resolveAntigravityAccountEmail } from "./antigravity-account";
import { hasDroneAgyLogin } from "./antigravity-cli-login";
import {
	defaultExecFile,
	detectCommandVersion,
	type ExecFailureError,
	type ExecFileLike,
	findExecutable,
	readSmallJson,
	sanitizeUpdateError,
} from "./antigravity-exec";
import { getAgentDir, PI_SDK_VERSION } from "./sdk";

export type { ExecFileLike } from "./antigravity-exec";
export const readPiSdkVersion = () => PI_SDK_VERSION;

export const ANTIGRAVITY_DOWNLOAD_URL = "https://antigravity.google/download";
const SECURITY_CLI = "/usr/bin/security";
const WEBSITE_UPDATE_MSG = "当前安装渠道需从官网安装包更新";
const updateState = { inFlight: null as Promise<AntigravityUpdateResult> | null };
const keychainCache = { homeDir: "", at: 0, value: false };

export interface AntigravityLocalOptions {
	agentDir?: string;
	homeDir?: string;
	env?: NodeJS.ProcessEnv;
	platform?: NodeJS.Platform;
	includeVersion?: boolean;
	execFile?: ExecFileLike;
	keychainHasEntry?: (service: string, account: string) => Promise<boolean>;
}

export interface AntigravityDetectedStatus {
	installed: boolean;
	source: "agy-cli" | "none";
	version: string | null;
	loggedIn: boolean;
	account: string | null;
	authMode: "profile-oauth" | "local-cli" | "api-key" | "none";
	binaryPath: string | null;
}

function hasNonEmptyRefreshToken(filePath: string): boolean {
	const parsed = readSmallJson(filePath);
	return typeof parsed?.refresh_token === "string" && parsed.refresh_token.trim().length > 0;
}

export function resolveLocalAgyBinary(
	options: Pick<AntigravityLocalOptions, "homeDir" | "env" | "platform"> = {},
): string | null {
	const env = options.env ?? process.env;
	const homeDir = options.homeDir ?? homedir();
	const win = (options.platform ?? process.platform) === "win32";
	const names = win ? ["agy.exe", "agy.cmd", "agy"] : ["agy"];
	const localAppData = env.LOCALAPPDATA?.trim() ?? "";
	const appData = env.APPDATA?.trim() ?? "";
	const preferred = win
		? [
				env.AGY_BIN?.trim() ?? "",
				join(homeDir, ".local", "bin", "agy.exe"),
				join(homeDir, ".local", "bin", "agy.cmd"),
				localAppData ? join(localAppData, "agy", "bin", "agy.exe") : "",
				localAppData ? join(localAppData, "Programs", "Antigravity", "agy.exe") : "",
				localAppData ? join(localAppData, "Antigravity", "bin", "agy.exe") : "",
				appData ? join(appData, "npm", "agy.cmd") : "",
				join(homeDir, "AppData", "Local", "agy", "bin", "agy.exe"),
				join(homeDir, "AppData", "Local", "Programs", "Antigravity", "agy.exe"),
			]
		: [env.AGY_BIN?.trim() ?? "", join(homeDir, ".local", "bin", "agy")];
	return findExecutable(names, preferred, env);
}

async function probeKeychain(
	homeDir: string,
	platform: NodeJS.Platform,
	execFn: ExecFileLike,
	useCache: boolean,
) {
	if (platform !== "darwin" || !existsSync(join(homeDir, ".gemini"))) return false;
	const now = Date.now();
	if (
		useCache &&
		keychainCache.homeDir === homeDir &&
		keychainCache.at > 0 &&
		now - keychainCache.at < 15_000
	) {
		return keychainCache.value;
	}
	const args = ["find-generic-password", "-s", "gemini", "-a", "antigravity"];
	const ok = await execFn(SECURITY_CLI, args, { timeout: 3_000 }).then(
		() => true,
		() => false,
	);
	if (useCache) Object.assign(keychainCache, { homeDir, at: now, value: ok });
	return ok;
}

export async function detectAntigravityStatus(
	options: AntigravityLocalOptions = {},
): Promise<AntigravityDetectedStatus> {
	const agentDir = options.agentDir ?? getAgentDir();
	const homeDir = options.homeDir ?? homedir();
	const env = options.env ?? process.env;
	const platform = options.platform ?? process.platform;
	const execFn = options.execFile ?? defaultExecFile;

	const agyBin = resolveLocalAgyBinary({ homeDir, env, platform });
	const hasDroneLogin = hasDroneAgyLogin(agentDir);
	const source = agyBin ? "agy-cli" : "none";
	const version =
		agyBin && options.includeVersion !== false ? await detectCommandVersion(agyBin, execFn, 4000) : null;
	const base = {
		installed: source !== "none",
		source,
		version,
		binaryPath: agyBin,
	} as const;

	if (hasDroneLogin) {
		const account = resolveAntigravityAccountEmail({
			agentDir,
			homeDir,
			hasDroneLogin,
			source,
		});
		return { ...base, loggedIn: true, account, authMode: "profile-oauth" };
	}
	const keychainOk = options.keychainHasEntry
		? await options.keychainHasEntry("gemini", "antigravity")
		: await probeKeychain(homeDir, platform, execFn, !options.execFile);
	if (keychainOk || hasNonEmptyRefreshToken(join(homeDir, ".gemini", "oauth_creds.json"))) {
		const active = readSmallJson(join(homeDir, ".gemini", "google_accounts.json"))?.active;
		const account = typeof active === "string" && active.trim() ? active.trim() : null;
		return { ...base, loggedIn: true, account, authMode: "local-cli" };
	}
	if (env.GEMINI_API_KEY?.trim()) return { ...base, loggedIn: true, account: null, authMode: "api-key" };
	return { ...base, loggedIn: false, account: null, authMode: "none" };
}

export async function getRuntimeEnvironmentStatus(
	options: AntigravityLocalOptions = {},
): Promise<RuntimeEnvironmentStatus> {
	const homeDir = options.homeDir ?? homedir();
	const env = options.env ?? process.env;
	const win = (options.platform ?? process.platform) === "win32";
	const execFn = options.execFile ?? defaultExecFile;
	const piBin = findExecutable(
		win ? ["pi.exe", "pi.cmd", "pi"] : ["pi"],
		[join(homeDir, ".local", "bin", win ? "pi.exe" : "pi")],
		env,
	);
	const [piCliVersion, detected] = await Promise.all([
		piBin ? detectCommandVersion(piBin, execFn, 3_000) : Promise.resolve(null),
		detectAntigravityStatus(options),
	]);
	const { binaryPath: _bin, ...antigravity } = detected;
	return { piSdkVersion: readPiSdkVersion(), piCliVersion, antigravity };
}

function isWebsiteUpdateHint(text: string): boolean {
	return /install from website|from the website|download.*website|manual update|self-update/iu.test(text);
}

async function updateLocalAgyCli(
	binaryPath: string,
	prevVersion: string | null,
	homeDir: string,
	execFn: ExecFileLike,
): Promise<AntigravityUpdateResult> {
	const readStatus = () =>
		JSON.stringify(readSmallJson(join(homeDir, ".gemini/antigravity-cli/updater/update_status.json")) ?? {});
	try {
		const { stdout, stderr } = await execFn(binaryPath, ["update"], { timeout: 120_000 });
		const version = (await detectCommandVersion(binaryPath, execFn, 4_000)) ?? prevVersion;
		if (isWebsiteUpdateHint(`${stdout}\n${stderr}\n${readStatus()}`)) {
			return {
				ok: false,
				updated: false,
				version,
				message: WEBSITE_UPDATE_MSG,
				downloadUrl: ANTIGRAVITY_DOWNLOAD_URL,
			};
		}
		const updated = Boolean(version && prevVersion && version !== prevVersion);
		const message = updated
			? `已更新至 agy ${version}`
			: version
				? `agy ${version} 已是最新版本`
				: "已是最新版本";
		return { ok: true, updated, version, message };
	} catch (error) {
		const version = (await detectCommandVersion(binaryPath, execFn, 4_000)) ?? prevVersion;
		const rec = error as Partial<ExecFailureError> | null | undefined;
		const rawHint = `${error instanceof Error ? error.message : String(error)}\n${rec?.stderr ?? ""}\n${rec?.stdout ?? ""}\n${readStatus()}`;
		const message = isWebsiteUpdateHint(rawHint)
			? WEBSITE_UPDATE_MSG
			: `更新失败：${sanitizeUpdateError(error)}`;
		return { ok: false, updated: false, version, message, downloadUrl: ANTIGRAVITY_DOWNLOAD_URL };
	}
}

async function runAntigravityRuntimeUpdate(
	options: AntigravityLocalOptions,
): Promise<AntigravityUpdateResult> {
	const homeDir = options.homeDir ?? homedir();
	const execFn = options.execFile ?? defaultExecFile;
	const current = await detectAntigravityStatus(options);
	if (current.source === "agy-cli" && current.binaryPath) {
		return updateLocalAgyCli(current.binaryPath, current.version, homeDir, execFn);
	}
	return {
		ok: false,
		updated: false,
		version: null,
		message: "请先安装 agy CLI",
		downloadUrl: ANTIGRAVITY_DOWNLOAD_URL,
	};
}
export function updateAntigravityRuntime(
	options: AntigravityLocalOptions = {},
): Promise<AntigravityUpdateResult> {
	if (updateState.inFlight) return updateState.inFlight;
	const pending = runAntigravityRuntimeUpdate(options).finally(() => {
		if (updateState.inFlight === pending) updateState.inFlight = null;
	});
	updateState.inFlight = pending;
	return pending;
}
