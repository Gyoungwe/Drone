import { execFile as nodeExecFile } from "node:child_process";
import { promisify } from "node:util";
import type {
	ComputerUseInstallState,
	ComputerUsePermissionsSnapshot,
	ComputerUsePermissionTarget,
	ComputerUseStatusSnapshot,
	ComputerUseTestResult,
} from "@gyoungwe/drone-contracts/nsh-protocol";
import {
	AgentDesktopInstallerManager,
	type InstallerRuntimeSnapshot,
} from "../../mcp/agent-desktop-installer";
import { AGENT_DESKTOP_VERSION, getAgentDesktopTarget } from "../../mcp/agent-desktop-manifest";
import {
	type ExecFileLike,
	probeAgentDesktopPermissionsJson,
	resolveManagedAgentDesktopBinary,
} from "../../mcp/agent-desktop-runtime";
import {
	isOverriddenByUserMcpJson,
	MANAGED_COMPUTER_USE_SERVER_NAME,
	resolveEffectiveComputerUseEnabled,
} from "../../session-engine/mcp-managed-desktop";
import { hostMcpTransportPool } from "../../session-engine/mcp-transport-pool";
import { preferences } from "../state";
import { type NshHostContext, NshHostError, type RpcHandler } from "../types";

const execFileAsync = promisify(nodeExecFile);
const PERMISSION_PANEL_URLS: Readonly<Record<ComputerUsePermissionTarget, string>> = {
	accessibility: "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
	"screen-recording": "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture",
};

const defaultExecFile: ExecFileLike = async (cmd, args, opts) => {
	const res = await execFileAsync(cmd, [...args], {
		timeout: opts.timeout,
		windowsHide: opts.windowsHide,
		shell: false,
		maxBuffer: opts.maxBuffer,
	});
	return { stdout: String(res.stdout ?? ""), stderr: String(res.stderr ?? "") };
};

export interface ComputerUseHandlerDeps {
	readonly platform?: NodeJS.Platform;
	readonly arch?: string;
	readonly execPath?: string;
	readonly appExecPath?: string;
	readonly installer?: AgentDesktopInstallerManager;
	readonly execFileImpl?: ExecFileLike;
	readonly disposeServer?: (name: string) => Promise<void>;
}

function normalizePlatform(raw: NodeJS.Platform): "darwin" | "win32" | "linux" {
	if (raw === "darwin" || raw === "win32") return raw;
	return "linux";
}

function parsePermissionTarget(raw: unknown): ComputerUsePermissionTarget {
	if (raw === "accessibility" || raw === "screen-recording") return raw;
	throw new NshHostError(
		"INVALID_ARGS",
		'Invalid permission target: expected "accessibility" or "screen-recording"',
	);
}

function parseOpenPermissionOptions(raw: unknown): { readonly requestPrompt: boolean } {
	if (raw === undefined) return { requestPrompt: false };
	if (!raw || typeof raw !== "object" || Array.isArray(raw))
		throw new NshHostError("INVALID_ARGS", "Expected options object");
	const proto = Object.getPrototypeOf(raw);
	if (proto !== Object.prototype && proto !== null)
		throw new NshHostError("INVALID_ARGS", "Invalid options prototype");
	for (const key of Reflect.ownKeys(raw)) {
		if (key !== "requestPrompt") throw new NshHostError("INVALID_ARGS", `Unsupported option: ${String(key)}`);
	}
	const prompt = (raw as { requestPrompt?: unknown }).requestPrompt;
	if (prompt !== undefined && typeof prompt !== "boolean")
		throw new NshHostError("INVALID_ARGS", "requestPrompt must be a boolean");
	return { requestPrompt: prompt === true };
}

function defaultPermissionsForPlatform(platform: NodeJS.Platform): ComputerUsePermissionsSnapshot {
	return platform === "darwin"
		? { accessibility: "unknown", screenRecording: "unknown" }
		: { accessibility: "not-applicable", screenRecording: "not-applicable" };
}

function resolveInstallState(
	available: boolean,
	source: ComputerUseStatusSnapshot["binarySource"],
	snap: InstallerRuntimeSnapshot,
): ComputerUseInstallState {
	if (snap.state === "downloading" || snap.state === "verifying") return snap.state;
	if (source === "corrupted") return "error";
	if (available) return "ready";
	if (snap.state === "error") return "error";
	return "missing";
}

function parseWindowProbeCounts(
	stdout: string,
): { readonly appCount: number; readonly windowCount: number } | null {
	try {
		const parsed = JSON.parse(stdout.trim()) as unknown;
		let list: unknown[] | null = null;
		if (Array.isArray(parsed)) {
			list = parsed;
		} else if (parsed && typeof parsed === "object") {
			const rec = parsed as Record<string, unknown>;
			if (rec.ok !== true) return null;
			if (Array.isArray(rec.data)) {
				list = rec.data;
			} else if (
				rec.data &&
				typeof rec.data === "object" &&
				Array.isArray((rec.data as { windows?: unknown }).windows)
			) {
				list = (rec.data as { windows: unknown[] }).windows;
			}
		}
		if (!list) return null;
		const apps = new Set<string>();
		for (const item of list) {
			if (item && typeof item === "object") {
				const rec = item as Record<string, unknown>;
				const app = rec.app ?? rec.app_name ?? rec.appName ?? rec.owner;
				if (typeof app === "string" && app.trim()) apps.add(app.trim());
			}
		}
		return { windowCount: list.length, appCount: apps.size };
	} catch {
		return null;
	}
}

async function runComputerUseConnectivityTest(
	ctx: NshHostContext,
	platform: NodeJS.Platform,
	deps: ComputerUseHandlerDeps,
	runExec: ExecFileLike,
): Promise<ComputerUseTestResult> {
	const start = Date.now();
	const resolved = resolveManagedAgentDesktopBinary({
		agentDir: ctx.agentDir,
		platform,
		execPath: deps.execPath,
		appExecPath: deps.appExecPath,
	});
	const failTest = (
		permissions: ComputerUsePermissionsSnapshot,
		errorCode: NonNullable<ComputerUseTestResult["errorCode"]>,
		message: string,
	): ComputerUseTestResult => ({ ok: false, latencyMs: Date.now() - start, permissions, errorCode, message });
	if (!resolved.available || !resolved.command) {
		return failTest(
			defaultPermissionsForPlatform(platform),
			"binary_missing",
			resolved.error ?? "桌面操控引擎尚未安装，请先启用并下载。",
		);
	}
	const permissions = await probeAgentDesktopPermissionsJson(resolved.command, {
		platform,
		execFileImpl: runExec,
	});
	if (platform === "darwin" && permissions.accessibility === "denied") {
		return failTest(permissions, "ax_not_granted", "缺少 macOS 辅助功能（Accessibility）权限，请先授权。");
	}
	if (platform === "darwin" && permissions.screenRecording === "denied") {
		return failTest(permissions, "sc_not_granted", "缺少 macOS 屏幕录制（Screen Recording）权限，请先授权。");
	}
	if (
		platform === "darwin" &&
		(permissions.accessibility !== "granted" || permissions.screenRecording !== "granted")
	) {
		return failTest(permissions, "probe_failed", "无法确认 macOS 桌面操控权限状态，请重试或检查系统权限。");
	}
	try {
		const { stdout } = await runExec(resolved.command, ["list-windows"], {
			timeout: 5_000,
			windowsHide: true,
			shell: false,
			maxBuffer: 256 * 1024,
		});
		const counts = parseWindowProbeCounts(stdout);
		const latencyMs = Date.now() - start;
		if (!counts)
			return failTest(
				permissions,
				"probe_failed",
				"agent-desktop list-windows 返回无效响应，连通性检查失败。",
			);
		return { ok: true, latencyMs, ...counts, permissions, message: `已连通 · ${latencyMs}ms` };
	} catch (error) {
		return failTest(permissions, "probe_failed", error instanceof Error ? error.message : String(error));
	}
}

async function openPermissionPanel(
	ctx: NshHostContext,
	platform: NodeJS.Platform,
	deps: ComputerUseHandlerDeps,
	runExec: ExecFileLike,
	rawTarget: unknown,
	rawOptions: unknown,
): Promise<{ readonly ok: boolean }> {
	const target = parsePermissionTarget(rawTarget);
	const { requestPrompt } = parseOpenPermissionOptions(rawOptions);
	if (platform !== "darwin") return { ok: false };
	if (requestPrompt) {
		const resolved = resolveManagedAgentDesktopBinary({
			agentDir: ctx.agentDir,
			platform,
			execPath: deps.execPath,
			appExecPath: deps.appExecPath,
		});
		if (resolved.available && resolved.command) {
			void runExec(resolved.command, ["permissions", "--request"], {
				timeout: 4_000,
				windowsHide: true,
				shell: false,
				maxBuffer: 64 * 1024,
			}).catch(() => undefined);
		}
	}
	await runExec("/usr/bin/open", [PERMISSION_PANEL_URLS[target]], {
		timeout: 5_000,
		windowsHide: true,
		shell: false,
		maxBuffer: 16 * 1024,
	});
	return { ok: true };
}

async function buildComputerUseStatus(
	ctx: NshHostContext,
	platform: NodeJS.Platform,
	arch: string,
	deps: ComputerUseHandlerDeps,
	installer: AgentDesktopInstallerManager,
	runExec: ExecFileLike,
	probePermissions: boolean,
): Promise<ComputerUseStatusSnapshot> {
	const saved = await preferences(ctx).read();
	const persisted = typeof saved.computerUseEnabled === "boolean" ? saved.computerUseEnabled : undefined;
	const resolved = resolveManagedAgentDesktopBinary({
		agentDir: ctx.agentDir,
		platform,
		execPath: deps.execPath,
		appExecPath: deps.appExecPath,
	});
	const target = getAgentDesktopTarget(platform, arch);
	const snap = installer.getSnapshot();
	const effectiveEnabled = resolveEffectiveComputerUseEnabled(persisted, resolved.source);
	const installState = resolveInstallState(resolved.available, resolved.source, snap);
	const permissions =
		probePermissions && resolved.available && resolved.command
			? await probeAgentDesktopPermissionsJson(resolved.command, { platform, execFileImpl: runExec })
			: defaultPermissionsForPlatform(platform);
	const overridden = isOverriddenByUserMcpJson(ctx.agentDir, ctx.defaultCwd);
	const error = resolved.source === "corrupted" ? resolved.error : snap.error;
	return {
		enabled: persisted ?? effectiveEnabled,
		effectiveEnabled,
		platform: normalizePlatform(platform),
		arch,
		supported: target !== null,
		binaryVersion: resolved.version ?? AGENT_DESKTOP_VERSION,
		binarySource: resolved.source,
		...(resolved.available && resolved.command ? { binaryPath: resolved.command } : {}),
		downloadSizeBytes: target?.sizeBytes ?? 0,
		installState,
		...(snap.progressPct !== undefined ? { progressPct: snap.progressPct } : {}),
		...(error ? { error } : {}),
		permissions,
		...(platform === "win32" ? { uipiNote: true } : {}),
		...(overridden ? { overriddenByUserMcpJson: true } : {}),
	};
}

export function createComputerUseHandlers(
	ctx: NshHostContext,
	deps: ComputerUseHandlerDeps = {},
): Record<string, RpcHandler> {
	const platform = deps.platform ?? process.platform;
	const arch = deps.arch ?? process.arch;
	const installer = deps.installer ?? new AgentDesktopInstallerManager();
	const runExec = deps.execFileImpl ?? defaultExecFile;
	const disposeServer =
		deps.disposeServer ??
		((name: string) => hostMcpTransportPool.disposeServer(name, undefined, "drone-managed"));
	const prefs = preferences(ctx);
	let opSeq = 0;

	const getStatus = (probe: boolean) =>
		buildComputerUseStatus(ctx, platform, arch, deps, installer, runExec, probe);
	const emitProgress = async (probe = false): Promise<ComputerUseStatusSnapshot> => {
		const status = await getStatus(probe);
		ctx.emitEvent({ type: "computer_use_progress", status });
		return status;
	};

	return {
		"settings.getComputerUseStatus": () => getStatus(true),
		"settings.setComputerUseEnabled": async (rawEnabled): Promise<ComputerUseStatusSnapshot> => {
			if (typeof rawEnabled !== "boolean") {
				throw new NshHostError("INVALID_ARGS", "Expected boolean enabled");
			}
			opSeq += 1;
			if (!rawEnabled) installer.cancel();
			await prefs.update((old) => ({ ...old, computerUseEnabled: rawEnabled }));
			if (!rawEnabled) await disposeServer(MANAGED_COMPUTER_USE_SERVER_NAME);
			await ctx.backend.sessions?.reloadMcpSessions?.();
			return emitProgress(true);
		},
		"settings.installComputerUseBinary": async (): Promise<ComputerUseStatusSnapshot> => {
			const seq = ++opSeq;
			await installer.install({ agentDir: ctx.agentDir, platform, arch }, () => {
				void emitProgress(false);
			});
			if (seq !== opSeq) return emitProgress(false);
			await prefs.update((old) => ({ ...old, computerUseEnabled: true }));
			await ctx.backend.sessions?.reloadMcpSessions?.();
			return emitProgress(true);
		},
		"settings.cancelComputerUseDownload": async (): Promise<ComputerUseStatusSnapshot> => {
			opSeq += 1;
			installer.cancel();
			return emitProgress(false);
		},
		"settings.openComputerUsePermissionSettings": (rawTarget, rawOptions) =>
			openPermissionPanel(ctx, platform, deps, runExec, rawTarget, rawOptions),
		"settings.testComputerUse": () => runComputerUseConnectivityTest(ctx, platform, deps, runExec),
	};
}
