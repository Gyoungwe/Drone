import { execFile as nodeExecFile } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { delimiter, join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(nodeExecFile);

export interface ResolvedAgentDesktopCommand {
	readonly command: string;
	readonly args: readonly string[];
	readonly source: "global-binary" | "npx-fallback";
}

export interface AgentDesktopCommandOptions {
	readonly envPath?: string;
	readonly platform?: NodeJS.Platform;
	readonly isExecutable?: (candidatePath: string) => boolean;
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

function defaultIsExecutable(candidatePath: string, platform: NodeJS.Platform): boolean {
	try {
		const stat = statSync(candidatePath);
		if (!stat.isFile()) return false;
		if (platform === "win32") return true;
		accessSync(candidatePath, constants.X_OK);
		return true;
	} catch {
		return false;
	}
}

function binaryCandidates(platform: NodeJS.Platform): readonly string[] {
	return platform === "win32" ? ["agent-desktop.exe", "agent-desktop.cmd"] : ["agent-desktop"];
}

/**
 * Safely detects a globally installed `agent-desktop` binary on `PATH` without invoking a shell,
 * falling back to `npx -y agent-desktop mcp`.
 */
export function resolveAgentDesktopServerCommand(
	options: AgentDesktopCommandOptions = {},
): ResolvedAgentDesktopCommand {
	const platform = options.platform ?? process.platform;
	const envPath = options.envPath ?? process.env.PATH ?? "";
	const isExec = options.isExecutable ?? ((p: string) => defaultIsExecutable(p, platform));
	const pathDelimiter = platform === "win32" ? ";" : delimiter;
	const dirs = envPath
		.split(pathDelimiter)
		.map((entry) => entry.trim())
		.filter((entry) => entry.length > 0);
	const names = binaryCandidates(platform);
	for (const dir of dirs) {
		for (const name of names) {
			if (isExec(join(dir, name))) {
				return { command: "agent-desktop", args: ["mcp"], source: "global-binary" };
			}
		}
	}
	return { command: "npx", args: ["-y", "agent-desktop", "mcp"], source: "npx-fallback" };
}

function detectMissingTccPermissions(output: string): string[] {
	const missing: string[] = [];
	const lower = output.toLowerCase();
	const deniedHint = /denied|not granted|missing|unauthorized|required|false|disabled|未授权|缺少/iu.test(
		output,
	);
	if (deniedHint && /accessibility|axuielement|辅助功能/iu.test(lower)) {
		missing.push("Accessibility (辅助功能)");
	}
	if (deniedHint && /screen\s*recording|screen\s*capture|屏幕录制/iu.test(lower)) {
		missing.push("Screen Recording (屏幕录制)");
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
	options: { timeout: number; windowsHide: boolean },
) => Promise<{ stdout: string; stderr: string }>;

/**
 * Fixed-args `execFile` status/TCC permission probe for `agent-desktop` (never invokes a shell).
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
	const file = resolved.source === "global-binary" ? "agent-desktop" : "npx";
	const args = resolved.source === "global-binary" ? ["status"] : ["-y", "agent-desktop", "status"];
	const run: ExecFileLike =
		options.execFileImpl ??
		(async (cmd, cmdArgs, opts) => {
			const res = await execFileAsync(cmd, [...cmdArgs], {
				timeout: opts.timeout,
				windowsHide: opts.windowsHide,
				maxBuffer: 256 * 1024,
			});
			return { stdout: String(res.stdout ?? ""), stderr: String(res.stderr ?? "") };
		});

	try {
		const { stdout, stderr } = await run(file, args, {
			timeout: options.timeoutMs ?? 8_000,
			windowsHide: true,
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
