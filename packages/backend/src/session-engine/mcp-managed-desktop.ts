import { lstatSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { ComputerUseBinarySource } from "@gyoungwe/drone-contracts/nsh-protocol";
import {
	canonicalMcpServerName,
	isWriteApprovalMcpServerConfig,
} from "@gyoungwe/drone-contracts/permissions";
import {
	type AgentDesktopCommandOptions,
	resolveManagedAgentDesktopBinary,
} from "../mcp/agent-desktop-runtime";
import { droneDir } from "../storage/drone-dir";
import type { LoadedMcpConfig, McpServerEntry } from "./sdk";

export const MANAGED_COMPUTER_USE_SERVER_NAME = "agent-desktop";
export const MANAGED_COMPUTER_USE_SOURCE = "drone-managed";

/**
 * Live transport-spawn guard for busy sessions: if a user toggles `computerUseEnabled = false`
 * mid-stream (when `reloadMcpSessions` skips busy sessions), refuses spawning/reconnecting the
 * host-managed `agent-desktop` subprocess without affecting user-configured `mcp.json` servers.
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
			"Managed Computer Use is disabled (computerUseEnabled=false); refusing to start agent-desktop.",
		);
	}
	const resolved = resolveManagedAgentDesktopBinary({ ...options, agentDir });
	if (!resolveEffectiveComputerUseEnabled(persisted, resolved.source) || !resolved.available) {
		throw new Error("Managed Computer Use is not active; refusing to start agent-desktop.");
	}
}

/**
 * Synchronously reads persisted `computerUseEnabled` from `<agentDir>/drone/nsh/settings.json`
 * without mutating disk state. Returns `undefined` when unset, missing, or symlinked.
 */
export function readPersistedComputerUseEnabled(agentDir: string): boolean | undefined {
	const dDir = droneDir(agentDir);
	const nshDir = join(dDir, "nsh");
	const settingsPath = join(nshDir, "settings.json");
	for (const p of [dDir, nshDir, settingsPath]) {
		const st = lstatSync(p, { throwIfNoEntry: false });
		if (st?.isSymbolicLink()) return undefined;
	}
	try {
		const parsed = JSON.parse(readFileSync(settingsPath, "utf8")) as unknown;
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
		const val = (parsed as Record<string, unknown>).computerUseEnabled;
		return typeof val === "boolean" ? val : undefined;
	} catch {
		return undefined;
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
	if (persisted !== undefined) return persisted;
	return source === "bundled";
}

/** True when `servers` already has a user-defined `agent-desktop` or write-approval desktop entry. */
export function hasUserAgentDesktopConfig(servers: readonly McpServerEntry[]): boolean {
	return servers.some(
		(s) =>
			canonicalMcpServerName(s.name) === MANAGED_COMPUTER_USE_SERVER_NAME ||
			isWriteApprovalMcpServerConfig(s.config as unknown as Record<string, unknown>),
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
			if (
				canonicalMcpServerName(name) === MANAGED_COMPUTER_USE_SERVER_NAME ||
				isWriteApprovalMcpServerConfig(cfg as Record<string, unknown>)
			) {
				return true;
			}
		}
		return false;
	} catch {
		return false;
	}
}

/** True when user `<agentDir>/mcp.json` or `<cwd>/.pi/mcp.json` defines `agent-desktop` (including `enabled: false`). */
export function isOverriddenByUserMcpJson(agentDir: string, cwd?: string): boolean {
	if (fileHasUserAgentDesktop(join(agentDir, "mcp.json"))) return true;
	if (cwd && resolve(cwd) !== resolve(agentDir)) {
		if (fileHasUserAgentDesktop(join(cwd, ".pi", "mcp.json"))) return true;
	}
	return false;
}

/**
 * In-memory managed `agent-desktop` virtual `McpServerEntry` injector.
 * Never writes `mcp.json`; deduplicates against user-configured entries (including `enabled: false`).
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
		source: "drone-managed",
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

function extractResultText(result: unknown): string {
	if (typeof result === "string") return result;
	if (!result || typeof result !== "object") return "";
	const rec = result as { content?: unknown; error?: unknown; message?: unknown };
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
	return parts.join("\n");
}

/**
 * Appends structured whitelist guidance markers to `agent-desktop` permission-denied tool results
 * so the UI can show a one-click Settings CTA and the model stops retrying blindly.
 */
export function annotateComputerUsePermissionError(
	toolName: string,
	result: unknown,
): { readonly content: Array<{ readonly type: "text"; readonly text: string }> } | undefined {
	if (!AGENT_DESKTOP_TOOL_RE.test(toolName.trim())) return undefined;
	const text = extractResultText(result);
	if (!text) return undefined;
	let action: "accessibility" | "screen-recording" | "install" | null = null;
	let label = "";
	if (MISSING_BIN_RE.test(text)) {
		action = "install";
		label = "桌面操控引擎尚未安装，请前往「设置 → 外观与桌面 → 桌面操控」一键下载启用，请勿继续重试。";
	} else if (AX_DENIED_RE.test(text)) {
		action = "accessibility";
		label =
			"缺少 macOS 辅助功能（Accessibility）权限，请前往「设置 → 外观与桌面 → 桌面操控」一键授权，请勿继续重试。";
	} else if (SC_DENIED_RE.test(text)) {
		action = "screen-recording";
		label =
			"缺少 macOS 屏幕录制（Screen Recording）权限，请前往「设置 → 外观与桌面 → 桌面操控」一键授权，请勿继续重试。";
	}
	if (!action) return undefined;
	const tag = `[drone:computer-use-action=open-settings:${action}]`;
	if (text.includes(tag)) return undefined;
	const existing =
		result && typeof result === "object" && Array.isArray((result as { content?: unknown }).content)
			? ((result as { content: Array<{ type: "text"; text: string }> }).content ?? [])
			: [{ type: "text" as const, text }];
	return { content: [...existing, { type: "text", text: `\n${label}\n${tag}` }] };
}
