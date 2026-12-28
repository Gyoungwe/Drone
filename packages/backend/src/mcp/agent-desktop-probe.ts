import { execFile as nodeExecFile } from "node:child_process";
import { promisify } from "node:util";
import type {
	ComputerUseBinarySource,
	ComputerUsePermissionState,
	ComputerUsePermissionsSnapshot,
} from "@gyoungwe/drone-contracts/nsh-protocol";
import { type AgentDesktopCommandOptions, resolveAgentDesktopServerCommand } from "./agent-desktop-runtime";

const execFileAsync = promisify(nodeExecFile);
const MIN_PROBE_TIMEOUT_MS = 1_000;
const MAX_PROBE_TIMEOUT_MS = 30_000;
const DEFAULT_PROBE_TIMEOUT_MS = 8_000;
const PERMISSIONS_PROBE_TIMEOUT_MS = 5_000;
const PERMISSIONS_PROBE_MAX_BUFFER = 64 * 1024;
export const MAX_AGENT_DESKTOP_PROBE_BUFFER_BYTES = 256 * 1024;

export const AGENT_DESKTOP_GUIDE_COMMAND = "agent-desktop permissions --guide";
export const AGENT_DESKTOP_STATUS_COMMAND = "agent-desktop status";

export interface AgentDesktopStatusProbe {
	readonly ok: boolean;
	readonly source: ComputerUseBinarySource;
	readonly missingPermissions: readonly string[];
	readonly guidance?: string;
	readonly guideCommand: string;
	readonly statusCommand: string;
	readonly rawOutput?: string;
}

export type ExecFileLike = (
	file: string,
	args: readonly string[],
	options: { timeout: number; windowsHide: boolean; shell: false; maxBuffer: number },
) => Promise<{ stdout: string; stderr: string }>;

const defaultExecFile: ExecFileLike = async (cmd, cmdArgs, opts) => {
	const res = await execFileAsync(cmd, [...cmdArgs], {
		timeout: opts.timeout,
		windowsHide: opts.windowsHide,
		shell: false,
		maxBuffer: opts.maxBuffer,
	});
	return { stdout: String(res.stdout ?? ""), stderr: String(res.stderr ?? "") };
};

const DENIED_HINT_RE = /denied|not granted|missing|unauthorized|required|false|disabled|未授权|缺少/iu;
const ACCESSIBILITY_RE = /accessibility|axuielement|辅助功能/iu;
const SCREEN_RECORDING_RE = /screen\s*recording|screen\s*capture|屏幕录制/iu;

function clampProbeTimeout(raw: number | undefined): number {
	if (typeof raw !== "number" || !Number.isFinite(raw)) return DEFAULT_PROBE_TIMEOUT_MS;
	return Math.max(MIN_PROBE_TIMEOUT_MS, Math.min(MAX_PROBE_TIMEOUT_MS, Math.floor(raw)));
}

export function detectMissingTccPermissions(output: string): string[] {
	const missing: string[] = [];
	let accLineMatched = false;
	let scrLineMatched = false;
	for (const line of output.split(/\r?\n/u)) {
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

function parsePermissionField(raw: unknown): ComputerUsePermissionState {
	if (raw === true) return "granted";
	if (raw === false) return "denied";
	if (typeof raw === "string") {
		const v = raw.trim().toLowerCase();
		if (v === "granted" || v === "true" || v === "ok" || v === "authorized") return "granted";
		if (
			v === "denied" ||
			v === "false" ||
			v === "not_granted" ||
			v === "not_determined" ||
			v === "not-determined" ||
			v === "restricted" ||
			v === "missing"
		) {
			return "denied";
		}
		return "unknown";
	}
	if (raw && typeof raw === "object") {
		const rec = raw as Record<string, unknown>;
		if (typeof rec.state === "string") return parsePermissionField(rec.state);
		if (typeof rec.granted === "boolean") return rec.granted ? "granted" : "denied";
		if (typeof rec.status === "string") return parsePermissionField(rec.status);
	}
	return "unknown";
}

function fallbackPermissionsFromText(combined: string, checkedAt: number): ComputerUsePermissionsSnapshot {
	const missing = detectMissingTccPermissions(combined);
	return {
		accessibility: missing.some((m) => m.startsWith("Accessibility")) ? "denied" : "unknown",
		screenRecording: missing.some((m) => m.startsWith("Screen Recording")) ? "denied" : "unknown",
		checkedAt,
	};
}

/**
 * Probes macOS TCC permissions via `agent-desktop permissions` (`shell: false`, 5s timeout, 64 KiB cap).
 * `agent-desktop v1.4.1` outputs `{ ok, command, data: { accessibility: { state }, screen_recording: { state } } }`
 * by default (with no `--json` flag). Error envelopes or non-JSON fail closed and never report `"granted"`.
 */
export async function probeAgentDesktopPermissionsJson(
	binaryPath: string,
	options: { readonly platform?: NodeJS.Platform; readonly execFileImpl?: ExecFileLike } = {},
): Promise<ComputerUsePermissionsSnapshot> {
	const platform = options.platform ?? process.platform;
	const checkedAt = Date.now();
	if (platform !== "darwin") {
		return { accessibility: "not-applicable", screenRecording: "not-applicable", checkedAt };
	}
	const run = options.execFileImpl ?? defaultExecFile;
	let capturedOutput = "";
	try {
		const { stdout, stderr } = await run(binaryPath, ["permissions"], {
			timeout: PERMISSIONS_PROBE_TIMEOUT_MS,
			windowsHide: true,
			shell: false,
			maxBuffer: PERMISSIONS_PROBE_MAX_BUFFER,
		});
		capturedOutput = `${stdout}\n${stderr}`;
		const parsed = JSON.parse(stdout.trim()) as unknown;
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
			return fallbackPermissionsFromText(capturedOutput, checkedAt);
		}
		const rec = parsed as Record<string, unknown>;
		if (rec.ok === false) {
			return fallbackPermissionsFromText(capturedOutput, checkedAt);
		}
		const dataObj =
			rec.data && typeof rec.data === "object" && !Array.isArray(rec.data)
				? (rec.data as Record<string, unknown>)
				: rec.permissions && typeof rec.permissions === "object" && !Array.isArray(rec.permissions)
					? (rec.permissions as Record<string, unknown>)
					: rec;
		return {
			accessibility: parsePermissionField(dataObj.accessibility),
			screenRecording: parsePermissionField(dataObj.screen_recording ?? dataObj.screenRecording),
			checkedAt,
		};
	} catch (error) {
		const errObj = error as { stdout?: unknown; stderr?: unknown; message?: unknown };
		const combined = `${capturedOutput}\n${String(errObj.stdout ?? "")}\n${String(errObj.stderr ?? "")}\n${String(errObj.message ?? error)}`;
		return fallbackPermissionsFromText(combined, checkedAt);
	}
}

/** Fixed-args `execFile` status/TCC permission probe for `agent-desktop` (`shell: false`). */
export async function probeAgentDesktopStatus(
	options: AgentDesktopCommandOptions & {
		readonly timeoutMs?: number;
		readonly execFileImpl?: ExecFileLike;
	} = {},
): Promise<AgentDesktopStatusProbe> {
	const platform = options.platform ?? process.platform;
	const resolved = resolveAgentDesktopServerCommand(options);
	const base = {
		source: resolved.source,
		guideCommand: AGENT_DESKTOP_GUIDE_COMMAND,
		statusCommand: AGENT_DESKTOP_STATUS_COMMAND,
	};
	if (!resolved.available || !resolved.command) {
		return {
			...base,
			ok: false,
			missingPermissions: [],
			guidance: resolved.error ?? "agent-desktop 引擎未安装，请在设置中启用并下载桌面操控引擎。",
		};
	}
	const run = options.execFileImpl ?? defaultExecFile;
	try {
		const { stdout, stderr } = await run(resolved.command, ["status"], {
			timeout: clampProbeTimeout(options.timeoutMs),
			windowsHide: true,
			shell: false,
			maxBuffer: MAX_AGENT_DESKTOP_PROBE_BUFFER_BYTES,
		});
		const combined = `${stdout}\n${stderr}`.trim();
		const missingPermissions = detectMissingTccPermissions(combined);
		if (missingPermissions.length > 0) {
			return {
				...base,
				ok: false,
				missingPermissions,
				guidance: formatTccGuidance(missingPermissions, platform),
				rawOutput: combined.slice(0, 600),
			};
		}
		return {
			...base,
			ok: true,
			missingPermissions: [],
			...(combined ? { rawOutput: combined.slice(0, 600) } : {}),
		};
	} catch (error) {
		const errObj = error as { stdout?: unknown; stderr?: unknown; message?: unknown };
		const combined =
			`${String(errObj.stdout ?? "")}\n${String(errObj.stderr ?? "")}\n${String(errObj.message ?? error)}`.trim();
		const missingPermissions = detectMissingTccPermissions(combined);
		return {
			...base,
			ok: false,
			missingPermissions,
			guidance: formatTccGuidance(missingPermissions, platform),
			rawOutput: combined.slice(0, 600),
		};
	}
}
