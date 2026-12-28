import { lstatSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { ComputerUseAction, ComputerUseBinarySource } from "@gyoungwe/drone-contracts/nsh-protocol";
import { canonicalMcpServerName } from "@gyoungwe/drone-contracts/permissions";
import {
	type AgentDesktopCommandOptions,
	resolveManagedAgentDesktopBinary,
} from "../mcp/agent-desktop-runtime";
import { droneDir } from "../storage/drone-dir";
import { applyDesktopSnapshotDefaults, DesktopOutputCompactor } from "./desktop-output-compactor";
import type { LoadedMcpConfig, McpServerEntry } from "./sdk";

export { applyDesktopSnapshotDefaults, DesktopOutputCompactor };

export const MANAGED_COMPUTER_USE_SERVER_NAME = "agent-desktop";
export const MANAGED_COMPUTER_USE_SOURCE = "drone-managed";

const DESKTOP_SERVER_NAMES = new Set(["agent-desktop", "computer-use"]);
const AGENT_DESKTOP_CMD_RE = /(?:^|[/\\:@=\s"'._-])agent[-_]desktop(?:$|[/\\@#:\s"'._-])/iu;

function isRealAgentDesktopServerConfig(name: string, cfg: Record<string, unknown>): boolean {
	if (DESKTOP_SERVER_NAMES.has(canonicalMcpServerName(name))) return true;
	if (typeof cfg.command === "string" && AGENT_DESKTOP_CMD_RE.test(cfg.command.trim())) return true;
	return (
		Array.isArray(cfg.args) &&
		cfg.args.some((arg) => typeof arg === "string" && AGENT_DESKTOP_CMD_RE.test(arg.trim()))
	);
}

/**
 * Live transport-spawn & send guard for busy sessions: if `computerUseEnabled` is disabled
 * mid-stream, refuses spawning or sending on the host-managed `agent-desktop` transport
 * without affecting user-configured `mcp.json` servers.
 */
export function assertManagedDesktopTransportAllowed(
	entry: McpServerEntry,
	agentDir: string,
	options: AgentDesktopCommandOptions = {},
): void {
	const source = (entry as unknown as { readonly source?: unknown }).source;
	if (source !== MANAGED_COMPUTER_USE_SOURCE) return;
	if (canonicalMcpServerName(entry.name) !== MANAGED_COMPUTER_USE_SERVER_NAME) return;
	const persisted = readPersistedComputerUseEnabled(agentDir);
	if (persisted === false) {
		throw new Error(
			"Managed Computer Use is disabled (computerUseEnabled=false); refusing to use managed agent-desktop.",
		);
	}
	const resolved = resolveManagedAgentDesktopBinary({ ...options, agentDir });
	if (!resolveEffectiveComputerUseEnabled(persisted, resolved.source) || !resolved.available) {
		throw new Error("Managed Computer Use is not active; refusing to use managed agent-desktop.");
	}
}

/**
 * Synchronously reads persisted `computerUseEnabled` from `<agentDir>/drone/nsh/settings.json`.
 * - Missing file (`ENOENT`) or unset key returns `undefined` (first-run auto policy).
 * - Symlink, malformed JSON, or IO error fails closed by returning `false`.
 */
export function readPersistedComputerUseEnabled(agentDir: string): boolean | undefined {
	const dDir = droneDir(agentDir);
	const nshDir = join(dDir, "nsh");
	const settingsPath = join(nshDir, "settings.json");
	for (const p of [dDir, nshDir, settingsPath]) {
		try {
			const st = lstatSync(p, { throwIfNoEntry: false });
			if (st?.isSymbolicLink()) return false;
		} catch {
			return false;
		}
	}
	let raw: string;
	try {
		raw = readFileSync(settingsPath, "utf8");
	} catch (error) {
		const code = (error as NodeJS.ErrnoException | undefined)?.code;
		return code === "ENOENT" ? undefined : false;
	}
	try {
		const parsed = JSON.parse(raw) as unknown;
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
		const val = (parsed as Record<string, unknown>).computerUseEnabled;
		if (val === undefined) return undefined;
		return typeof val === "boolean" ? val : false;
	} catch {
		return false;
	}
}

/**
 * Tri-state effective enablement:
 * - Explicit `true` / `false` strictly honored.
 * - Unset (`undefined`): `true` for bundled cold-shell binaries (out-of-the-box), `false` otherwise.
 */
export function resolveEffectiveComputerUseEnabled(
	persisted: boolean | undefined,
	source: ComputerUseBinarySource,
): boolean {
	if (source === "corrupted") return false;
	if (persisted !== undefined) return persisted;
	return source === "bundled";
}

/** True ONLY when `servers` already has a real desktop (`agent-desktop`/`computer-use`) entry. */
export function hasUserAgentDesktopConfig(servers: readonly McpServerEntry[]): boolean {
	return servers.some((s) =>
		isRealAgentDesktopServerConfig(s.name, (s.config ?? {}) as unknown as Record<string, unknown>),
	);
}

function fileHasUserAgentDesktop(filePath: string): boolean {
	try {
		const parsed = JSON.parse(readFileSync(filePath, "utf8").replace(/^\uFEFF/u, "")) as unknown;
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
		const doc = parsed as Record<string, unknown>;
		const map = doc.mcpServers ?? doc["mcp-servers"] ?? doc.servers;
		if (!map || typeof map !== "object" || Array.isArray(map)) return false;
		for (const [name, cfg] of Object.entries(map as Record<string, unknown>)) {
			if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) continue;
			if (isRealAgentDesktopServerConfig(name, cfg as Record<string, unknown>)) return true;
		}
		return false;
	} catch {
		return false;
	}
}

/** True when user `<agentDir>/mcp.json` or `<cwd>/.pi/mcp.json` defines a real desktop server. */
export function isOverriddenByUserMcpJson(agentDir: string, cwd?: string): boolean {
	if (fileHasUserAgentDesktop(join(agentDir, "mcp.json"))) return true;
	if (cwd && resolve(cwd) !== resolve(agentDir)) {
		if (fileHasUserAgentDesktop(join(cwd, ".pi", "mcp.json"))) return true;
	}
	return false;
}

/** True only when the router explicitly flagged desktop-control intent from the raw user prompt. */
export function isExplicitDesktopRouteIntent(route: { readonly desktopControlIntent?: boolean }): boolean {
	return route.desktopControlIntent === true;
}

/**
 * True when an explicit desktop-control request should surface a structured `computerUseAction: "install"`
 * prompt (0 subprocesses spawned): not explicitly disabled, not overridden in user `mcp.json`, and binary
 * is `missing` or `corrupted`.
 */
export function shouldPromptComputerUseInstall(
	agentDir: string,
	cwd?: string,
	options: AgentDesktopCommandOptions = {},
): boolean {
	if (!agentDir) return false;
	if (readPersistedComputerUseEnabled(agentDir) === false) return false;
	if (isOverriddenByUserMcpJson(agentDir, cwd)) return false;
	const resolved = resolveManagedAgentDesktopBinary({ ...options, agentDir });
	return resolved.source === "missing" || resolved.source === "corrupted";
}

export function shouldPromptDesktopInstallForRoute(
	route: { readonly desktopControlIntent?: boolean },
	agentDir?: string,
	cwd?: string,
): boolean {
	return Boolean(
		agentDir && isExplicitDesktopRouteIntent(route) && shouldPromptComputerUseInstall(agentDir, cwd),
	);
}

/**
 * In-memory managed `agent-desktop` virtual `McpServerEntry` injector.
 * Never writes `mcp.json`; deduplicates against user-configured desktop entries (including `enabled: false`).
 */
export function mergeManagedAgentDesktopServer(
	config: LoadedMcpConfig,
	agentDir: string,
	options: AgentDesktopCommandOptions = {},
): LoadedMcpConfig {
	if (hasUserAgentDesktopConfig(config.servers)) return config;
	const resolved = resolveManagedAgentDesktopBinary({ ...options, agentDir });
	const persisted = readPersistedComputerUseEnabled(agentDir);
	const effective = resolveEffectiveComputerUseEnabled(persisted, resolved.source);
	if (!effective || !resolved.available || !resolved.command) return config;

	const virtualEntry = {
		name: MANAGED_COMPUTER_USE_SERVER_NAME,
		scope: "user",
		source: MANAGED_COMPUTER_USE_SOURCE,
		config: {
			command: resolved.command,
			args: ["mcp"],
			exposure: "deferred",
			requiresWriteApproval: true,
		},
	} as unknown as McpServerEntry;
	return { ...config, servers: [...config.servers, virtualEntry] };
}

const AX_DENIED_RE = /ax_not_granted|accessibility[^\n]*(?:denied|not granted|missing|unauthorized)/iu;
const SC_DENIED_RE =
	/sc_not_granted|screen[\s_-]*(?:recording|capture)[^\n]*(?:denied|not granted|missing|unauthorized)/iu;
const MISSING_BIN_RE = /COMPUTER_USE_BINARY_MISSING/u;
const AGENT_DESKTOP_TOOL_RE = /^mcp__(?:agent[-_]desktop|computer[-_]use)__/iu;

function extractErrorText(result: unknown): { readonly isErr: boolean; readonly text: string } {
	if (!result || typeof result !== "object") return { isErr: false, text: "" };
	const rec = result as { isError?: unknown; content?: unknown; error?: unknown; message?: unknown };
	const isErr = rec.isError === true || typeof rec.error === "string";
	const parts: string[] = [];
	if (typeof rec.error === "string") parts.push(rec.error);
	if (typeof rec.message === "string") parts.push(rec.message);
	if (Array.isArray(rec.content)) {
		for (const item of rec.content) {
			if (item && typeof item === "object" && (item as { type?: unknown }).type === "text") {
				const txt = (item as { text?: unknown }).text;
				if (typeof txt === "string") parts.push(txt);
			}
		}
	}
	return { isErr, text: parts.join("\n") };
}

const COMPUTER_USE_ACTION_SET = new Set<string>(["accessibility", "screen-recording", "install"]);

/** Extracts a whitelisted `computerUseAction` enum strictly from error tool details. */
export function extractComputerUseAction(status: string, details: unknown): ComputerUseAction | undefined {
	if (status !== "error" || !details || typeof details !== "object" || Array.isArray(details)) {
		return undefined;
	}
	const raw = (details as Record<string, unknown>).computerUseAction;
	return typeof raw === "string" && COMPUTER_USE_ACTION_SET.has(raw) ? (raw as ComputerUseAction) : undefined;
}

/**
 * Annotates trusted desktop MCP tool error results with structured whitelist `details.computerUseAction`
 * and concise Chinese stop-retry guidance. Never triggers on non-error snapshots or arbitrary text.
 */
export function annotateComputerUsePermissionError(
	toolName: string,
	result: unknown,
):
	| {
			readonly content: Array<{ readonly type: "text"; readonly text: string }>;
			readonly details: Record<string, unknown> & { readonly computerUseAction: ComputerUseAction };
	  }
	| undefined {
	if (!AGENT_DESKTOP_TOOL_RE.test(toolName.trim())) return undefined;
	const { isErr, text } = extractErrorText(result);
	if (!text) return undefined;
	let action: ComputerUseAction | null = null;
	let label = "";
	if (isErr && MISSING_BIN_RE.test(text)) {
		action = "install";
		label = "桌面操控引擎尚未安装，请前往「设置 → 外观与桌面 → 桌面操控」一键下载启用，请勿继续重试。";
	} else if (isErr && AX_DENIED_RE.test(text)) {
		action = "accessibility";
		label =
			"缺少 macOS 辅助功能（Accessibility）权限，请前往「设置 → 外观与桌面 → 桌面操控」一键授权，请勿继续重试。";
	} else if (isErr && SC_DENIED_RE.test(text)) {
		action = "screen-recording";
		label =
			"缺少 macOS 屏幕录制（Screen Recording）权限，请前往「设置 → 外观与桌面 → 桌面操控」一键授权，请勿继续重试。";
	}
	if (!action) return undefined;
	const tag = `[drone:computer-use-action=open-settings:${action}]`;
	const rec = result as { content?: unknown; details?: unknown };
	const existingDetails =
		rec.details && typeof rec.details === "object" && !Array.isArray(rec.details)
			? (rec.details as Record<string, unknown>)
			: {};
	const existingContent = Array.isArray(rec.content)
		? (rec.content as Array<{ type: "text"; text: string }>)
		: [{ type: "text" as const, text }];
	const nextContent = text.includes(tag)
		? existingContent
		: [...existingContent, { type: "text" as const, text: `\n${label}\n${tag}` }];
	return { content: nextContent, details: { ...existingDetails, computerUseAction: action } };
}

/** Runs permission-error annotation first, then compacts successful desktop snapshot / list_apps results. */
export function handleManagedDesktopToolResult(
	event: {
		readonly toolName: string;
		readonly input?: unknown;
		readonly content?: unknown;
		readonly structuredContent?: unknown;
		readonly isError?: boolean;
	},
	compactor: DesktopOutputCompactor,
) {
	return (
		annotateComputerUsePermissionError(event.toolName, event) ??
		compactor.compactToolResult(event.toolName, event, event.input)
	);
}
