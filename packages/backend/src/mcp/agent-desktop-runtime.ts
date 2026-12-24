import { execFile as nodeExecFile } from "node:child_process";
import { accessSync, constants, realpathSync, statSync } from "node:fs";
import { posix, win32 } from "node:path";
import { promisify } from "node:util";
import { hasControlChar } from "@gyoungwe/drone-contracts";

const execFileAsync = promisify(nodeExecFile);
const MIN_PROBE_TIMEOUT_MS = 1_000;
const MAX_PROBE_TIMEOUT_MS = 30_000;
const DEFAULT_PROBE_TIMEOUT_MS = 8_000;
export const MAX_AGENT_DESKTOP_PROBE_BUFFER_BYTES = 256 * 1024;
const UNSAFE_PATH_CHARS_RE = /[;|&$`<>'!?*]/u;
const PATH_TRAVERSAL_RE = /(?:^|[\\/])\.\.(?:[\\/]|$)/u;
const WIN_DRIVE_ABS_RE = /^[a-zA-Z]:[\\/]/u;

export interface ResolvedAgentDesktopCommand {
	readonly command: string;
	readonly args: readonly string[];
	readonly source: "global-binary" | "npx-fallback";
}

export interface AgentDesktopCommandOptions {
	readonly envPath?: string;
	readonly platform?: NodeJS.Platform;
	readonly isExecutable?: (candidatePath: string) => boolean;
	readonly realpath?: (candidatePath: string) => string;
}

export interface AgentDesktopStatusProbe {
	readonly ok: boolean;
	readonly source: "global-binary" | "npx-fallback";
	readonly missingPermissions: readonly string[];
	readonly guidance?: string;
	readonly guideCommand: string;
	readonly statusCommand: string;
	readonly rawOutput?: string;
}

export const AGENT_DESKTOP_GUIDE_COMMAND = "agent-desktop permissions --guide";
export const AGENT_DESKTOP_STATUS_COMMAND = "agent-desktop status";

function verifyResolvedTarget(
	candidatePath: string,
	platform: NodeJS.Platform,
	resolveRealpath: (p: string) => string,
	customIsExec?: (p: string) => boolean,
): string | null {
	if (customIsExec) {
		if (!customIsExec(candidatePath)) return null;
		let target = candidatePath;
		try {
			target = resolveRealpath(candidatePath);
		} catch {
			return null;
		}
		if (!target || hasControlChar(target)) return null;
		if (platform === "win32" && !target.toLowerCase().endsWith(".exe")) return null;
		return target;
	}
	try {
		const real = resolveRealpath(candidatePath);
		if (!real || hasControlChar(real)) return null;
		if (platform === "win32" && !real.toLowerCase().endsWith(".exe")) return null;
		const stat = statSync(real);
		if (!stat.isFile()) return null;
		if (platform === "win32") return real;
		accessSync(real, constants.X_OK);
		return real;
	} catch {
		return null;
	}
}

function binaryCandidates(platform: NodeJS.Platform): readonly string[] {
	return platform === "win32" ? ["agent-desktop.exe"] : ["agent-desktop"];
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
	if (platform === "win32") {
		return WIN_DRIVE_ABS_RE.test(dir) ? dir : null;
	}
	return dir.startsWith("/") ? dir : null;
}

function clampProbeTimeout(raw: number | undefined): number {
	if (typeof raw !== "number" || !Number.isFinite(raw)) return DEFAULT_PROBE_TIMEOUT_MS;
	return Math.max(MIN_PROBE_TIMEOUT_MS, Math.min(MAX_PROBE_TIMEOUT_MS, Math.floor(raw)));
}

/**
 * Safely detects a globally installed `agent-desktop` binary on absolute `PATH` entries without
 * invoking a shell (rejecting relative/CWD/traversal entries), falling back to `npx -y agent-desktop mcp`.
 */
export function resolveAgentDesktopServerCommand(
	options: AgentDesktopCommandOptions = {},
): ResolvedAgentDesktopCommand {
	const platform = options.platform ?? process.platform;
	const envPath = options.envPath ?? process.env.PATH ?? "";
	const resolveRealpath = options.realpath ?? (options.isExecutable ? (p: string) => p : realpathSync);
	const pathDelimiter = platform === "win32" ? ";" : ":";
	const joinPath = platform === "win32" ? win32.join : posix.join;
	const names = binaryCandidates(platform);
	for (const rawEntry of envPath.split(pathDelimiter)) {
		const dir = sanitizeAbsolutePathDir(rawEntry, platform);
		if (!dir) continue;
		for (const name of names) {
			const candidatePath = joinPath(dir, name);
			const verified = verifyResolvedTarget(candidatePath, platform, resolveRealpath, options.isExecutable);
			if (verified) {
				return { command: verified, args: ["mcp"], source: "global-binary" };
			}
		}
	}
	return { command: "npx", args: ["-y", "agent-desktop", "mcp"], source: "npx-fallback" };
}

const DENIED_HINT_RE = /denied|not granted|missing|unauthorized|required|false|disabled|未授权|缺少/iu;
const ACCESSIBILITY_RE = /accessibility|axuielement|辅助功能/iu;
const SCREEN_RECORDING_RE = /screen\s*recording|screen\s*capture|屏幕录制/iu;

function detectMissingTccPermissions(output: string): string[] {
	const missing: string[] = [];
	const lines = output.split(/\r?\n/u);
	let accLineMatched = false;
	let scrLineMatched = false;
	for (const line of lines) {
		if (!DENIED_HINT_RE.test(line)) continue;
		if (ACCESSIBILITY_RE.test(line)) accLineMatched = true;
		if (SCREEN_RECORDING_RE.test(line)) scrLineMatched = true;
	}
	if (accLineMatched || scrLineMatched) {
		if (accLineMatched) missing.push("Accessibility (辅助功能)");
		if (scrLineMatched) missing.push("Screen Recording (屏幕录制)");
		return missing;
	}
	if (DENIED_HINT_RE.test(output)) {
		if (ACCESSIBILITY_RE.test(output)) missing.push("Accessibility (辅助功能)");
		if (SCREEN_RECORDING_RE.test(output)) missing.push("Screen Recording (屏幕录制)");
	}
	return missing;
}

function formatTccGuidance(missingPermissions: readonly string[], platform: NodeJS.Platform): string {
	if (platform === "darwin") {
		const perms =
			missingPermissions.length > 0
				? missingPermissions.join("、")
				: "Accessibility (辅助功能)、Screen Recording (屏幕录制)";
		return `macOS 缺少桌面控制权限（${perms}）。请在「系统设置 → 隐私与安全性」授予权限，或运行 \`${AGENT_DESKTOP_GUIDE_COMMAND}\` 查看指引，随后运行 \`${AGENT_DESKTOP_STATUS_COMMAND}\` 复检。`;
	}
	return `agent-desktop 状态检查未通过。请运行 \`${AGENT_DESKTOP_GUIDE_COMMAND}\` 与 \`${AGENT_DESKTOP_STATUS_COMMAND}\` 排查环境与权限。`;
}

export type ExecFileLike = (
	file: string,
	args: readonly string[],
	options: { timeout: number; windowsHide: boolean; shell: false; maxBuffer: number },
) => Promise<{ stdout: string; stderr: string }>;

/**
 * Fixed-args `execFile` status/TCC permission probe for `agent-desktop` (`shell: false`, bounded timeout & buffer).
 * Returns actionable macOS TCC guidance when permissions are missing or the CLI fails.
 */
export async function probeAgentDesktopStatus(
	options: AgentDesktopCommandOptions & {
		readonly timeoutMs?: number;
		readonly execFileImpl?: ExecFileLike;
	} = {},
): Promise<AgentDesktopStatusProbe> {
	const platform = options.platform ?? process.platform;
	const resolved = resolveAgentDesktopServerCommand(options);
	const file = resolved.command;
	const args = resolved.source === "global-binary" ? ["status"] : ["-y", "agent-desktop", "status"];
	const run: ExecFileLike =
		options.execFileImpl ??
		(async (cmd, cmdArgs, opts) => {
			const res = await execFileAsync(cmd, [...cmdArgs], {
				timeout: opts.timeout,
				windowsHide: opts.windowsHide,
				shell: false,
				maxBuffer: opts.maxBuffer,
			});
			return { stdout: String(res.stdout ?? ""), stderr: String(res.stderr ?? "") };
		});

	try {
		const { stdout, stderr } = await run(file, args, {
			timeout: clampProbeTimeout(options.timeoutMs),
			windowsHide: true,
			shell: false,
			maxBuffer: MAX_AGENT_DESKTOP_PROBE_BUFFER_BYTES,
		});
		const combined = `${stdout}\n${stderr}`.trim();
		const missingPermissions = detectMissingTccPermissions(combined);
		if (missingPermissions.length > 0) {
			return {
				ok: false,
				source: resolved.source,
				missingPermissions,
				guidance: formatTccGuidance(missingPermissions, platform),
				guideCommand: AGENT_DESKTOP_GUIDE_COMMAND,
				statusCommand: AGENT_DESKTOP_STATUS_COMMAND,
				rawOutput: combined.slice(0, 600),
			};
		}
		return {
			ok: true,
			source: resolved.source,
			missingPermissions: [],
			guideCommand: AGENT_DESKTOP_GUIDE_COMMAND,
			statusCommand: AGENT_DESKTOP_STATUS_COMMAND,
			...(combined ? { rawOutput: combined.slice(0, 600) } : {}),
		};
	} catch (error) {
		const errObj = error as { stdout?: unknown; stderr?: unknown; message?: unknown };
		const combined = `${String(errObj.stdout ?? "")}\n${String(errObj.stderr ?? "")}\n${String(
			errObj.message ?? error,
		)}`.trim();
		const missingPermissions = detectMissingTccPermissions(combined);
		return {
			ok: false,
			source: resolved.source,
			missingPermissions,
			guidance: formatTccGuidance(missingPermissions, platform),
			guideCommand: AGENT_DESKTOP_GUIDE_COMMAND,
			statusCommand: AGENT_DESKTOP_STATUS_COMMAND,
			rawOutput: combined.slice(0, 600),
		};
	}
}
