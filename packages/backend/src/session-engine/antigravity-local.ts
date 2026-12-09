import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { AntigravityUpdateResult, RuntimeEnvironmentStatus } from "@drone/shared";
import { atomicWriteFileSync } from "../atomic-write";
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

const ANTIGRAVITY_JITI_SPECS: readonly (readonly [string, string])[] = [
	["@earendil-works/pi-coding-agent", "@earendil-works/pi-coding-agent"],
	["@earendil-works/pi-ai", "@earendil-works/pi-ai"],
	["@earendil-works/pi-ai/compat", "@earendil-works/pi-ai/compat"],
	["@earendil-works/pi-ai/models", "@earendil-works/pi-ai/models"],
	["@earendil-works/pi-ai/oauth", "@earendil-works/pi-ai/oauth"],
	["@earendil-works/pi-ai/providers/all", "@earendil-works/pi-ai/providers/all"],
	["typebox", "typebox"],
	["typebox/compile", "typebox/compile"],
	["typebox/value", "typebox/value"],
	["@sinclair/typebox", "typebox"],
	["@sinclair/typebox/compile", "typebox/compile"],
	["@sinclair/typebox/value", "typebox/value"],
	["@agentclientprotocol/sdk", "@agentclientprotocol/sdk"],
	["@agentclientprotocol/sdk/unstable", "@agentclientprotocol/sdk/unstable"],
	["@modelcontextprotocol/sdk/types.js", "@modelcontextprotocol/sdk/types.js"],
	["@modelcontextprotocol/sdk/server/index.js", "@modelcontextprotocol/sdk/server/index.js"],
	[
		"@modelcontextprotocol/sdk/server/streamableHttp.js",
		"@modelcontextprotocol/sdk/server/streamableHttp.js",
	],
	["zod", "zod"],
	["proper-lockfile", "proper-lockfile"],
	["unzipper", "unzipper"],
];

interface PiJitiInstance {
	import(id: string): Promise<unknown>;
	esmResolve(id: string, opts?: { try?: boolean }): string | undefined;
}

interface PiJitiModule {
	createJiti: (id: string, opts?: Record<string, unknown>) => PiJitiInstance;
}

function resolveAntigravityAsarPkgJsonPath(): string {
	return createRequire(import.meta.url).resolve("pi-antigravity-acp-provider/package.json");
}

const piPkgJsonPath = () =>
	resolve(
		dirname(dirname(resolveAntigravityAsarPkgJsonPath())),
		"@earendil-works/pi-coding-agent/package.json",
	);

function toAliasTarget(resolved: string | undefined): string | undefined {
	if (!resolved) return undefined;
	return resolved.startsWith("file:") ? fileURLToPath(resolved) : resolved;
}

function readPackageDependencyNames(pkgJsonPath: string): string[] {
	try {
		const raw = JSON.parse(readFileSync(pkgJsonPath, "utf8")) as {
			dependencies?: Record<string, unknown>;
			peerDependencies?: Record<string, unknown>;
		};
		return [...Object.keys(raw.dependencies ?? {}), ...Object.keys(raw.peerDependencies ?? {})];
	} catch {
		return [];
	}
}

function buildAntigravityJitiAliases(
	resolver: PiJitiInstance,
	asarPkgJsonPath: string | null,
): Record<string, string> {
	const alias: Record<string, string> = {};
	for (const [aliasKey, targetSpec] of ANTIGRAVITY_JITI_SPECS) {
		const resolved = toAliasTarget(resolver.esmResolve(targetSpec, { try: true }));
		if (resolved) alias[aliasKey] = resolved;
	}
	if (asarPkgJsonPath) {
		for (const depName of readPackageDependencyNames(asarPkgJsonPath)) {
			if (depName in alias) continue;
			const resolved = toAliasTarget(resolver.esmResolve(depName, { try: true }));
			if (resolved) alias[depName] = resolved;
		}
	}
	return alias;
}

export function createPiJiti(options?: { fsCache?: boolean }): { import(id: string): Promise<unknown> } {
	let asarPkgJsonPath: string | null = null;
	try {
		asarPkgJsonPath = resolveAntigravityAsarPkgJsonPath();
	} catch {
		asarPkgJsonPath = null;
	}
	const anchor = asarPkgJsonPath ?? import.meta.url;
	const jitiMod = createRequire(anchor)("jiti") as PiJitiModule;
	const resolver = jitiMod.createJiti(anchor, { interopDefault: true, fsCache: false });
	const alias = buildAntigravityJitiAliases(resolver, asarPkgJsonPath);
	return jitiMod.createJiti(anchor, {
		interopDefault: true,
		fsCache: options?.fsCache ?? true,
		alias,
	});
}

/**
 * Rewrite an Electron `app.asar` path to its physical `app.asar.unpacked` counterpart when present on disk.
 * Required for `pi-antigravity-acp-provider` so its internal `import.meta.url` points outside `app.asar`
 * when spawning `supervisor.mjs` via external Node.js.
 */
export function preferUnpackedAsarPath(
	filePath: string,
	exists: (candidate: string) => boolean = existsSync,
): string {
	const unpacked = filePath.replace(/([/\\])app\.asar([/\\])/u, "$1app.asar.unpacked$2");
	return unpacked !== filePath && exists(unpacked) ? unpacked : filePath;
}

export function resolveAntigravityPackageDir(): string {
	return preferUnpackedAsarPath(dirname(resolveAntigravityAsarPkgJsonPath()));
}

export function readPiSdkVersion(): string {
	try {
		const pkg = JSON.parse(readFileSync(piPkgJsonPath(), "utf8")) as { version?: unknown };
		if (typeof pkg.version === "string" && pkg.version.trim()) return pkg.version.trim();
	} catch {
		// Fall back to imported SDK constant.
	}
	return PI_SDK_VERSION;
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

export function ensureAntigravityAcpConfig(
	agentDir = getAgentDir(),
	hasLocalAgyCli = Boolean(resolveLocalAgyBinary()),
): void {
	const configPath = join(agentDir, "antigravity-acp-provider", "config.json");
	if (!existsSync(configPath)) {
		const body = `${JSON.stringify({ permissions: "default", runtimeUpdates: "manual" }, null, 2)}\n`;
		atomicWriteFileSync(configPath, body, { mode: 0o600 });
		return;
	}
	if (!hasLocalAgyCli) return;
	const parsed = readSmallJson(configPath);
	if (parsed?.permissions === "yolo") {
		atomicWriteFileSync(configPath, `${JSON.stringify({ ...parsed, permissions: "default" }, null, 2)}\n`, {
			mode: 0o600,
		});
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
	const managedVersion = hasProfileToken || !agyBin ? readManagedAcpVersion(homeDir) : null;
	const preferManaged = !hasDroneLogin && hasProfileToken && managedVersion !== null;
	const source = preferManaged ? "managed-acp" : agyBin ? "agy-cli" : managedVersion ? "managed-acp" : "none";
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

	if (hasDroneLogin || hasProfileToken)
		return { ...base, loggedIn: true, account: null, authMode: "profile-oauth" };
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
			message: `更新失败：${sanitizeUpdateError(error)}`,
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
