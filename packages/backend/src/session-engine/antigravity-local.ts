import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { AntigravityUpdateResult, RuntimeEnvironmentStatus } from "@drone/shared";
import { atomicWriteFileSync } from "../atomic-write";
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
import {
	createPiJiti,
	preferUnpackedAsarPath,
	readPiSdkVersion,
	resolveAntigravityPackageDir,
} from "./antigravity-jiti";
import { getAgentDir } from "./sdk";

export type { ExecFileLike } from "./antigravity-exec";
export { createPiJiti, preferUnpackedAsarPath, readPiSdkVersion, resolveAntigravityPackageDir };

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
	updateManagedRuntime?: () => Promise<{ version: string; changed: boolean }>;
}

export interface AntigravityDetectedStatus {
	installed: boolean;
	source: "agy-cli" | "managed-acp" | "none";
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

export function hasProfileOAuthToken(agentDir = getAgentDir()): boolean {
	return hasNonEmptyRefreshToken(
		join(agentDir, "antigravity-acp-provider", "gemini", "antigravity-acp", "acp_token.json"),
	);
}

function readManagedAcpVersion(homeDir: string): string | null {
	const dir = join(homeDir, ".local", "opt", "agy-acp", "current");
	for (const name of ["install-receipt.json", "install-integrity.json"]) {
		const version = readSmallJson(join(dir, name))?.version;
		if (typeof version === "string" && version.trim()) return version.trim();
	}
	return null;
}

export function resolveLocalAgyBinary(
	options: Pick<AntigravityLocalOptions, "homeDir" | "env" | "platform"> = {},
): string | null {
	const env = options.env ?? process.env;
	const homeDir = options.homeDir ?? homedir();
	const win = (options.platform ?? process.platform) === "win32";
	const names = win ? ["agy.exe", "agy"] : ["agy"];
	return findExecutable(
		names,
		[env.AGY_BIN?.trim() ?? "", join(homeDir, ".local", "bin", win ? "agy.exe" : "agy")],
		env,
	);
}

function expandHomePath(raw: string, homeDir: string): string {
	return raw === "~" || raw.startsWith("~/") ? join(homeDir, raw.slice(1)) : raw;
}

export function resolveManagedAcpBinary(
	options: Pick<AntigravityLocalOptions, "homeDir" | "env" | "platform"> = {},
): string | null {
	const env = options.env ?? process.env;
	const homeDir = options.homeDir ?? homedir();
	const win = (options.platform ?? process.platform) === "win32";
	const envBin = env.AGY_ACP_BIN?.trim() ?? "";
	const managedDir = join(homeDir, ".local", "opt", "agy-acp", "current");
	const preferred = [
		envBin ? expandHomePath(envBin, homeDir) : "",
		join(managedDir, "agy_acp_server.par"),
		join(managedDir, "agy_acp_server.exe"),
		join(homeDir, ".local", "bin", "agy_acp_server.par"),
	];
	return findExecutable(
		win ? ["agy_acp_server.par", "agy_acp_server.exe"] : ["agy_acp_server.par"],
		preferred,
		env,
	);
}

export function ensureAntigravityAcpConfig(
	agentDir = getAgentDir(),
	hasLocalAgyCli = Boolean(resolveLocalAgyBinary()),
): void {
	const configPath = join(agentDir, "antigravity-acp-provider", "config.json");
	if (!existsSync(configPath)) {
		const body = `${JSON.stringify({ permissions: "default", runtimeUpdates: "automatic" }, null, 2)}\n`;
		atomicWriteFileSync(configPath, body, { mode: 0o600 });
		return;
	}
	const parsed = readSmallJson(configPath);
	if (!parsed) return;
	// Migrate Drone's exact legacy auto-generated default (`{ permissions: "default", runtimeUpdates: "manual" }`)
	// without overwriting user-customized configs (e.g. saved by `/antigravity-acp updates manual`).
	const isLegacyDroneDefault =
		Object.keys(parsed).length === 2 &&
		parsed.permissions === "default" &&
		parsed.runtimeUpdates === "manual";
	let next: Record<string, unknown> | null = isLegacyDroneDefault
		? { ...parsed, runtimeUpdates: "automatic" }
		: null;
	if (hasLocalAgyCli && parsed.permissions === "yolo") {
		next = { ...(next ?? parsed), permissions: "default" };
	}
	if (next) {
		atomicWriteFileSync(configPath, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
	}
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
	const hasProfileToken = hasProfileOAuthToken(agentDir);
	const managedVersion = readManagedAcpVersion(homeDir);
	const managedBinary = resolveManagedAcpBinary({ homeDir, env, platform });
	const hasManagedAcp = managedVersion !== null || managedBinary !== null;
	const preferManaged = !hasDroneLogin && hasProfileToken && hasManagedAcp;
	const source = preferManaged ? "managed-acp" : agyBin ? "agy-cli" : hasManagedAcp ? "managed-acp" : "none";
	const version =
		!preferManaged && agyBin && options.includeVersion !== false
			? await detectCommandVersion(agyBin, execFn, 4_000)
			: managedVersion;
	const base = {
		installed: source !== "none",
		source,
		version,
		binaryPath: preferManaged ? null : agyBin,
	} as const;

	if (hasDroneLogin || hasProfileToken) {
		const account = resolveAntigravityAccountEmail({
			agentDir,
			homeDir,
			hasProfileToken,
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

function formatManagedUpdateError(error: unknown): string {
	const raw = error instanceof Error ? error.message : String(error);
	if (/externally managed/iu.test(raw)) {
		return "当前 Antigravity ACP 运行时由外部管理（如 AGY_ACP_BIN），请通过原渠道手动更新";
	}
	if (
		/ACP registry|fetch failed|ENOTFOUND|ECONNREFUSED|ECONNRESET|ETIMEDOUT|TimeoutError|AbortError|UND_ERR/iu.test(
			raw,
		)
	) {
		return `无法连接官方 ACP 注册表（${sanitizeUpdateError(error)}），请检查网络或代理后重试`;
	}
	return `更新失败：${sanitizeUpdateError(error)}`;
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
	try {
		const res = options.updateManagedRuntime
			? await options.updateManagedRuntime()
			: await (
					(await createPiJiti().import(resolve(resolveAntigravityPackageDir(), "src/acp/setup.ts"))) as {
						updateAntigravityAcpRuntime: () => Promise<{ version: string; changed: boolean }>;
					}
				).updateAntigravityAcpRuntime();
		const message = res.changed
			? `已更新至 Antigravity ACP ${res.version}`
			: `Antigravity ACP ${res.version} 已是最新版本`;
		return { ok: true, updated: res.changed, version: res.version, message };
	} catch (error) {
		return {
			ok: false,
			updated: false,
			version: current.version,
			message: formatManagedUpdateError(error),
		};
	}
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
