import { accessSync, constants, lstatSync, realpathSync, statSync } from "node:fs";
import { posix, win32 } from "node:path";
import { hasControlChar } from "@gyoungwe/drone-contracts";
import type { ComputerUseBinarySource } from "@gyoungwe/drone-contracts/nsh-protocol";
import { verifyManagedAgentDesktopBinary } from "./agent-desktop-installer";
import { AGENT_DESKTOP_VERSION } from "./agent-desktop-manifest";

export {
	AGENT_DESKTOP_GUIDE_COMMAND,
	AGENT_DESKTOP_STATUS_COMMAND,
	type AgentDesktopStatusProbe,
	detectMissingTccPermissions,
	type ExecFileLike,
	MAX_AGENT_DESKTOP_PROBE_BUFFER_BYTES,
	probeAgentDesktopPermissionsJson,
	probeAgentDesktopStatus,
} from "./agent-desktop-probe";

const UNSAFE_PATH_CHARS_RE = /[;|&$`<>'!?*]/u;
const PATH_TRAVERSAL_RE = /(?:^|[\\/])\.\.(?:[\\/]|$)/u;
const WIN_DRIVE_ABS_RE = /^[a-zA-Z]:[\\/]/u;

export interface ResolvedAgentDesktopCommand {
	readonly available: boolean;
	readonly command: string;
	readonly args: readonly string[];
	readonly source: ComputerUseBinarySource;
	readonly version?: string;
	readonly error?: string;
}

export interface AgentDesktopCommandOptions {
	readonly agentDir?: string;
	readonly envPath?: string;
	readonly platform?: NodeJS.Platform;
	readonly execPath?: string;
	readonly appExecPath?: string;
	readonly allowGlobalPath?: boolean;
	readonly isExecutable?: (candidatePath: string) => boolean;
	readonly realpath?: (candidatePath: string) => string;
}

function verifyResolvedTarget(
	candidatePath: string,
	platform: NodeJS.Platform,
	resolveRealpath: (p: string) => string,
	customIsExec?: (p: string) => boolean,
): string | null {
	try {
		if (customIsExec && !customIsExec(candidatePath)) return null;
		const real = resolveRealpath(candidatePath);
		if (!real || hasControlChar(real)) return null;
		if (platform === "win32" && !real.toLowerCase().endsWith(".exe")) return null;
		if (!customIsExec) {
			if (!statSync(real).isFile()) return null;
			if (platform !== "win32") accessSync(real, constants.X_OK);
		}
		return real;
	} catch {
		return null;
	}
}

function verifyNonSymlinkRegularExecutable(
	candidatePath: string,
	platform: NodeJS.Platform,
	customIsExec?: (p: string) => boolean,
): boolean {
	if (!candidatePath || hasControlChar(candidatePath)) return false;
	if (platform === "win32" && !candidatePath.toLowerCase().endsWith(".exe")) return false;
	if (customIsExec) return customIsExec(candidatePath);
	try {
		const info = lstatSync(candidatePath);
		if (info.isSymbolicLink() || !info.isFile()) return false;
		if (platform !== "win32") accessSync(candidatePath, constants.X_OK);
		return true;
	} catch {
		return false;
	}
}

function binaryNameForPlatform(platform: NodeJS.Platform): string {
	return platform === "win32" ? "agent-desktop.exe" : "agent-desktop";
}

function sanitizeAbsolutePathDir(rawEntry: string, platform: NodeJS.Platform): string | null {
	let dir = rawEntry.trim();
	if (platform === "win32" && dir.length >= 2 && dir.startsWith('"') && dir.endsWith('"')) {
		dir = dir.slice(1, -1).trim();
	}
	if (
		!dir ||
		dir.includes('"') ||
		hasControlChar(dir) ||
		UNSAFE_PATH_CHARS_RE.test(dir) ||
		PATH_TRAVERSAL_RE.test(dir)
	) {
		return null;
	}
	return platform === "win32" ? (WIN_DRIVE_ABS_RE.test(dir) ? dir : null) : dir.startsWith("/") ? dir : null;
}

function resolveBundledCandidatePaths(
	platform: NodeJS.Platform,
	execPath: string | undefined,
	appExecPath: string | undefined,
): string[] {
	const pathApi = platform === "win32" ? win32 : posix;
	const binName = binaryNameForPlatform(platform);
	const candidates: string[] = [];
	if (execPath) {
		const runtimeDir = pathApi.dirname(execPath);
		const resourcesDir = pathApi.dirname(runtimeDir);
		if (
			pathApi.basename(runtimeDir).toLowerCase() === "runtime" &&
			pathApi.basename(resourcesDir).toLowerCase() === "resources"
		) {
			candidates.push(pathApi.join(resourcesDir, "bin", binName));
		}
	}
	if (appExecPath) {
		const appDir = pathApi.dirname(appExecPath);
		if (platform === "darwin" && pathApi.basename(appDir) === "MacOS") {
			candidates.push(pathApi.join(pathApi.dirname(appDir), "Resources", "bin", binName));
		} else if (platform === "win32") {
			candidates.push(pathApi.join(appDir, "resources", "bin", binName));
		}
	}
	return candidates;
}

/**
 * Resolves `agent-desktop` strictly by priority:
 * `bundled` > `managed` (SHA-256 verified) > `global-binary` (opt-in only) > `missing`.
 * Never falls back to `npx -y agent-desktop mcp`.
 */
export function resolveManagedAgentDesktopBinary(
	options: AgentDesktopCommandOptions = {},
): ResolvedAgentDesktopCommand {
	const platform = options.platform ?? process.platform;
	const execPath = options.execPath ?? process.execPath;
	const appExecPath = options.appExecPath ?? process.env.DRONE_APP_EXEC_PATH;
	for (const candidate of resolveBundledCandidatePaths(platform, execPath, appExecPath)) {
		if (verifyNonSymlinkRegularExecutable(candidate, platform, options.isExecutable)) {
			return {
				available: true,
				command: candidate,
				args: ["mcp"],
				source: "bundled",
				version: AGENT_DESKTOP_VERSION,
			};
		}
	}
	if (options.agentDir) {
		const managed = verifyManagedAgentDesktopBinary(options.agentDir, platform);
		if (managed?.status === "ok") {
			return {
				available: true,
				command: managed.command,
				args: ["mcp"],
				source: "managed",
				version: managed.version,
			};
		}
		if (managed?.status === "corrupted") {
			return { available: false, command: "", args: ["mcp"], source: "corrupted", error: managed.error };
		}
	}
	if (options.allowGlobalPath) {
		const envPath = options.envPath ?? process.env.PATH ?? "";
		const resolveRealpath = options.realpath ?? (options.isExecutable ? (p: string) => p : realpathSync);
		const pathDelimiter = platform === "win32" ? ";" : ":";
		const joinPath = platform === "win32" ? win32.join : posix.join;
		const binName = binaryNameForPlatform(platform);
		for (const rawEntry of envPath.split(pathDelimiter)) {
			const dir = sanitizeAbsolutePathDir(rawEntry, platform);
			if (!dir) continue;
			const verified = verifyResolvedTarget(
				joinPath(dir, binName),
				platform,
				resolveRealpath,
				options.isExecutable,
			);
			if (verified) {
				return { available: true, command: verified, args: ["mcp"], source: "global-binary" };
			}
		}
	}
	return { available: false, command: "", args: ["mcp"], source: "missing" };
}

/** Backward-compatible server command resolver (bundled > managed > global-binary > missing, no npx fallback). */
export function resolveAgentDesktopServerCommand(
	options: AgentDesktopCommandOptions = {},
): ResolvedAgentDesktopCommand {
	return resolveManagedAgentDesktopBinary({ allowGlobalPath: true, ...options });
}
