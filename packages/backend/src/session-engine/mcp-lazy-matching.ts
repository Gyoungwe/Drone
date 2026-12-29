import { createRequire } from "node:module";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { mcpNamespace } from "@earendil-works/pi-mcp";
import {
	isMcpServerAllowedByPolicy,
	isToolAllowedByPolicy,
	TURN_GATE_POLICY_CHANNEL,
	type TurnGatePolicy,
	type TurnGatePolicyRequest,
} from "@gyoungwe/drone-contracts";
import { type ExtensionAPI, type ExtensionContext, type McpServerEntry, TOOL_SEARCH_TOOL_NAME } from "./sdk";

const requirePi = createRequire(import.meta.resolve("@earendil-works/pi-coding-agent"));
const piMcpModule: {
	MCP_SERVERS_SECTION: string;
	renderServersSection: (servers: readonly { entry: McpServerEntry }[]) => string | undefined;
} = requirePi("./extensions/mcp/index.js");

export const MCP_SERVERS_SECTION_KEY = piMcpModule.MCP_SERVERS_SECTION;
export const MCP_TAIL_UPDATE_CUSTOM_TYPE = "drone-mcp-update";
const CODEMODE_SECTION_KEY = "codemode";
const CONNECTING_BULLET_RE = /^(\s*[-*]\s+[^\s:(]+)\s*\(connecting:[^)\n]*\)/gmu;
const CONNECTING_INLINE_RE = /\s*\(connecting:\s*its tools are not listed yet[^)\n]*\)/giu;
const CONNECTING_NS_RE = /^\s*[-*]\s+([^\s:(]+)\s*\(connecting:[^)\n]*\)/gmu;

export const RESOURCE_TOOLS = new Set([
	"list_mcp_resources",
	"list_mcp_resource_templates",
	"read_mcp_resource",
]);

function configuredExposures(entry: McpServerEntry): Set<string> {
	const base = entry.config.exposure ?? "codemode";
	return new Set([base, ...Object.values(entry.config.toolExposure ?? {})]);
}

/**
 * True when an enabled MCP server exposes only deferred (and optionally hidden) tools, with neither
 * `direct` nor `codemode` tools. Such servers must NOT pre-spawn child processes during session init.
 */
export function isDeferredOnlyMcpServer(entry: McpServerEntry): boolean {
	if (entry.config.enabled === false) return false;
	const exposures = configuredExposures(entry);
	return exposures.has("deferred") && !exposures.has("direct") && !exposures.has("codemode");
}

function normalizeToken(value: string): string {
	return value.toLowerCase().replaceAll(/[^a-z0-9]/gu, "");
}

const MANAGED_DESKTOP_QUERY_RE = /agent[-_ ]?desktop|computer[-_ ]?use|desktop|桌面|窗口|操控应用|\bgui\b/iu;

function isManagedDesktopEntry(entry: McpServerEntry): boolean {
	return (entry as unknown as { readonly source?: unknown }).source === "drone-managed";
}

export function matchLazyServersForQuery(
	query: string,
	lazyEntries: readonly McpServerEntry[],
	pi: Pick<ExtensionAPI, "getActiveTools" | "getAllTools">,
	options?: { readonly allowWakeAllFallback?: boolean },
): McpServerEntry[] {
	if (lazyEntries.length === 0) return [];
	const allowFallback = options?.allowWakeAllFallback !== false;
	const fallbackEntries = lazyEntries.filter((entry) => !isManagedDesktopEntry(entry));
	const trimmed = query.trim().toLowerCase();
	if (!trimmed) return allowFallback ? fallbackEntries : [];
	const effective = trimmed.replace(/^select\s*:/u, "").trim();

	// Skip waking MCP servers only when the query is an exact match for an already-known tool name.
	if (!/\s/u.test(effective)) {
		const exactActive = pi
			.getActiveTools()
			.some((name) => name !== TOOL_SEARCH_TOOL_NAME && name.toLowerCase() === effective);
		if (exactActive) return [];
		const exactDeferred = pi
			.getAllTools()
			.some((tool) => tool.exposure === "deferred" && tool.name.toLowerCase() === effective);
		if (exactDeferred) return [];
	}

	const normQuery = normalizeToken(effective);
	const tokens = effective
		.split(/[^a-z0-9_\u4e00-\u9fff]+/u)
		.map(normalizeToken)
		.filter((tok) => tok.length >= 2);

	const targeted = lazyEntries.filter((entry) => {
		if (isManagedDesktopEntry(entry) && MANAGED_DESKTOP_QUERY_RE.test(effective)) return true;
		const nameNorm = normalizeToken(entry.name);
		const nsNorm = normalizeToken(mcpNamespace(entry.name));
		if (normQuery.includes(nsNorm) || normQuery.includes(nameNorm)) return true;
		return tokens.some(
			(tok) =>
				tok === nameNorm ||
				tok === nsNorm ||
				(tok.length >= 4 && (nameNorm.includes(tok) || nsNorm.includes(tok))),
		);
	});
	return targeted.length > 0 ? targeted : allowFallback ? fallbackEntries : [];
}

export function matchLazyServerForToolName(
	toolName: string,
	lazyEntries: readonly McpServerEntry[],
	input?: unknown,
): McpServerEntry[] {
	const base = toolName
		.trim()
		.toLowerCase()
		.replace(/^(?:pi_)+/u, "");
	if (RESOURCE_TOOLS.has(base)) {
		const server =
			input && typeof input === "object" && typeof (input as { server?: unknown }).server === "string"
				? (input as { server: string }).server.trim()
				: "";
		if (server) {
			const normTarget = normalizeToken(server);
			return lazyEntries.filter(
				(entry) =>
					normalizeToken(entry.name) === normTarget ||
					normalizeToken(mcpNamespace(entry.name)) === normTarget,
			);
		}
		return lazyEntries.filter((entry) => !isManagedDesktopEntry(entry));
	}
	if (!base.startsWith("mcp__")) return [];
	const rest = base.slice(5);
	const sepIdx = rest.indexOf("__");
	if (sepIdx <= 0) return [];
	const ns = normalizeToken(`mcp__${rest.slice(0, sepIdx)}`);
	return lazyEntries.filter((entry) => normalizeToken(mcpNamespace(entry.name)) === ns);
}

export function filterServersSectionByPolicy(
	section: string | undefined,
	isAllowed: (server: string) => boolean,
): string | undefined {
	if (!section) return undefined;
	const lines = section.split("\n");
	const intro = lines[0] ?? "";
	const keptBullets = lines.slice(1).filter((line) => {
		const match = line.match(/^\s*[-*]\s+(mcp__\S+)/iu);
		if (!match?.[1]) return true;
		return isAllowed(match[1]);
	});
	const hasAnyServerLine = keptBullets.some((line) => /^\s*[-*]\s+mcp__/iu.test(line));
	return hasAnyServerLine ? [intro, ...keptBullets].join("\n") : undefined;
}

export function mergeServersSectionText(
	existing: string | undefined,
	incoming: string | undefined,
): string | undefined {
	if (!incoming) return existing;
	if (!existing) return incoming;
	const existingLines = existing.split("\n");
	const incomingLines = incoming.split("\n");
	const intro = existingLines[0] ?? "";
	const incomingIntro = incomingLines[0] ?? "";
	let nextIntro = intro;
	if (incomingIntro.includes("`codemode`") && !nextIntro.includes("`codemode`")) {
		nextIntro = `${nextIntro} Call the tools of \`codemode\` servers from codemode scripts.`;
	}
	if (incomingIntro.includes("`tool_search`") && !nextIntro.includes("`tool_search`")) {
		nextIntro = `${nextIntro} Load the tools of \`tool_search\` servers with \`tool_search\`.`;
	}
	const seen = new Set(existingLines.slice(1));
	const extraBullets = incomingLines.slice(1).filter((line) => !seen.has(line));
	return [nextIntro, ...existingLines.slice(1), ...extraBullets].join("\n");
}

export function mergeLazyServersSection(
	existing: string | undefined,
	pending: readonly McpServerEntry[],
): string | undefined {
	if (pending.length === 0) return existing;
	const lazySection = piMcpModule.renderServersSection(pending.map((entry) => ({ entry })));
	return mergeServersSectionText(existing, lazySection);
}

export function formatLazyPendingLines(pending: ReadonlyMap<string, McpServerEntry>): string[] {
	return [...pending.values()]
		.sort((a, b) => a.name.localeCompare(b.name))
		.map((entry) => {
			const scopeLabel = entry.override ? "global, project override" : (entry.scope ?? entry.source);
			return `  ${entry.name}: deferred (lazy, idle) · ${scopeLabel}`;
		});
}

export function selectWakeTargetsForCommand(
	action: string | undefined,
	serverName: string | undefined,
	pending: ReadonlyMap<string, McpServerEntry>,
): McpServerEntry[] {
	if (pending.size === 0) return [];
	if (serverName) return [...pending.values()].filter((s) => s.name === serverName);
	if (action === "reconnect") return [...pending.values()];
	if (action === "login" || action === "logout") {
		return [...pending.values()].filter((s) => "url" in s.config && typeof s.config.url === "string");
	}
	return [];
}

export function ensureToolSearchActive(pi: ExtensionAPI): void {
	const hasToolSearch = pi
		.getAllTools()
		.some((tool) => tool.name === TOOL_SEARCH_TOOL_NAME && Boolean(tool.reachesTools));
	if (!hasToolSearch) return;
	const active = pi.getActiveTools();
	if (!active.includes(TOOL_SEARCH_TOOL_NAME)) {
		pi.setActiveTools([...active, TOOL_SEARCH_TOOL_NAME]);
	}
}

export async function formatCombinedMcpStatus(
	eagerServerCount: number,
	subCommands: readonly ((args: string, ctx: import("./sdk").ExtensionContext) => Promise<void> | void)[],
	pending: ReadonlyMap<string, McpServerEntry>,
	baseHandler: Parameters<ExtensionAPI["registerCommand"]>[1]["handler"],
	ctx: Parameters<Parameters<ExtensionAPI["registerCommand"]>[1]["handler"]>[1],
): Promise<void> {
	const lines: string[] = [];
	const captureCtx = {
		...ctx,
		ui: {
			...ctx.ui,
			notify: (msg: string) => {
				if (!msg.startsWith("No MCP servers configured")) lines.push(msg);
			},
		},
	};
	if (eagerServerCount > 0) await baseHandler("", captureCtx);
	for (const cmd of subCommands) await cmd("", captureCtx);
	const lazyLines = formatLazyPendingLines(pending);
	if (lazyLines.length > 0) {
		lines.push(lines.length === 0 ? `MCP servers:\n${lazyLines.join("\n")}` : lazyLines.join("\n"));
	}
	if (lines.length === 0) {
		await baseHandler("", ctx);
		return;
	}
	ctx.ui.notify(lines.join("\n"), "info");
}

export function readLazyTurnGatePolicy(pi: ExtensionAPI, ctx: ExtensionContext): TurnGatePolicy | undefined {
	const sessionId = ctx.sessionManager?.getSessionId?.() ?? "";
	if (!sessionId || typeof pi.events?.emit !== "function") return undefined;
	const req: TurnGatePolicyRequest = { v: 1, sessionId };
	pi.events.emit(TURN_GATE_POLICY_CHANNEL, req);
	return req.policy;
}

export interface FrozenMcpPromptState {
	captured: boolean;
	mcpServers: string | undefined;
	codemode: string | undefined;
	readonly connectingNamespaces: Set<string>;
	readonly announcedServers: Set<string>;
	readonly pendingTailNotices: Set<string>;
}

export function createFrozenMcpPromptState(): FrozenMcpPromptState {
	return {
		captured: false,
		mcpServers: undefined,
		codemode: undefined,
		connectingNamespaces: new Set(),
		announcedServers: new Set(),
		pendingTailNotices: new Set(),
	};
}

export function resetFrozenMcpPromptState(frozen: FrozenMcpPromptState): void {
	frozen.captured = false;
	frozen.mcpServers = undefined;
	frozen.codemode = undefined;
	frozen.connectingNamespaces.clear();
	frozen.announcedServers.clear();
	frozen.pendingTailNotices.clear();
}

/** Strip transient `(connecting: its tools are not listed yet...)` annotations from top system sections. */
export function stripTransientConnectingText(section: string | undefined): string | undefined {
	if (section === undefined) return undefined;
	return section.replaceAll(CONNECTING_BULLET_RE, "$1").replaceAll(CONNECTING_INLINE_RE, "");
}

function extractConnectingNamespaces(section: string | undefined): Set<string> {
	const result = new Set<string>();
	if (!section) return result;
	for (const match of section.matchAll(CONNECTING_NS_RE)) {
		if (match[1]) result.add(match[1]);
	}
	return result;
}

export function noteActivatedLazyServers(frozen: FrozenMcpPromptState, names: readonly string[]): void {
	if (!frozen.captured) return;
	for (const name of names) {
		const label = mcpNamespace(name);
		if (!frozen.announcedServers.has(label)) frozen.pendingTailNotices.add(label);
	}
}

export function buildMcpTailUpdateContext(
	frozen: FrozenMcpPromptState,
	messages: readonly AgentMessage[],
): { messages: AgentMessage[] } | undefined {
	if (frozen.pendingTailNotices.size === 0) return undefined;
	const labels = [...frozen.pendingTailNotices].sort((a, b) => a.localeCompare(b));
	for (const label of labels) frozen.announcedServers.add(label);
	frozen.pendingTailNotices.clear();
	const filtered = messages.filter(
		(msg) => !(msg.role === "custom" && msg.customType === MCP_TAIL_UPDATE_CUSTOM_TYPE),
	);
	const notice = {
		role: "custom" as const,
		customType: MCP_TAIL_UPDATE_CUSTOM_TYPE,
		display: false,
		content: `[MCP update] Newly ready MCP server(s): ${labels.join(", ")}. Discover or call their tools via tool_search or codemode.`,
		details: { servers: labels },
		timestamp: Date.now(),
	};
	return { messages: [...filtered, notice] };
}

function applySectionValue(
	sections: Record<string, string | undefined>,
	key: string,
	value: string | undefined,
): void {
	if (value !== undefined) sections[key] = value;
	else delete sections[key];
}

export async function mergeLazyBeforeAgentStart(
	pi: ExtensionAPI,
	subInstances: readonly {
		readonly beforeAgentStartHandlers: readonly ((ev: unknown, ctx: ExtensionContext) => unknown)[];
	}[],
	lazyPending: ReadonlyMap<string, McpServerEntry>,
	event: { systemPromptOptions: { sections: Record<string, string | undefined> } },
	ctx: ExtensionContext,
	frozen?: FrozenMcpPromptState,
): Promise<void> {
	const policy = readLazyTurnGatePolicy(pi, ctx);
	const sections = event.systemPromptOptions.sections;
	const liveConnecting = new Set([
		...extractConnectingNamespaces(sections[CODEMODE_SECTION_KEY]),
		...extractConnectingNamespaces(sections[MCP_SERVERS_SECTION_KEY]),
	]);
	if (frozen?.captured) {
		const unlisted = new Set((sections[MCP_SERVERS_SECTION_KEY] ?? "").match(/mcp__[^\s:(]+/giu) ?? []);
		for (const ns of [...frozen.connectingNamespaces]) {
			if (!liveConnecting.has(ns)) {
				frozen.connectingNamespaces.delete(ns);
				if (!unlisted.has(ns) && !frozen.announcedServers.has(ns)) frozen.pendingTailNotices.add(ns);
			}
		}
		const mcpValue = policy
			? filterServersSectionByPolicy(frozen.mcpServers, (s) => isMcpServerAllowedByPolicy(s, policy))
			: frozen.mcpServers;
		applySectionValue(sections, MCP_SERVERS_SECTION_KEY, mcpValue);
		applySectionValue(sections, CODEMODE_SECTION_KEY, frozen.codemode);
		return;
	}
	let merged = sections[MCP_SERVERS_SECTION_KEY];
	for (const sub of subInstances) {
		const subSections: Record<string, string> =
			sections.codemode !== undefined ? { codemode: sections.codemode } : {};
		const subEvent = {
			...event,
			systemPromptOptions: { ...event.systemPromptOptions, sections: subSections },
		};
		for (const h of sub.beforeAgentStartHandlers) await h(subEvent, ctx);
		merged = mergeServersSectionText(merged, subSections[MCP_SERVERS_SECTION_KEY]);
	}
	const allowed = [...lazyPending.values()].filter((e) => isMcpServerAllowedByPolicy(e.name, policy));
	if (allowed.length > 0) {
		if (isToolAllowedByPolicy(TOOL_SEARCH_TOOL_NAME, policy)) ensureToolSearchActive(pi);
		merged = mergeLazyServersSection(merged, allowed);
	}
	if (policy) merged = filterServersSectionByPolicy(merged, (s) => isMcpServerAllowedByPolicy(s, policy));
	const cleanMcp = stripTransientConnectingText(merged);
	const cleanCodemode = stripTransientConnectingText(sections[CODEMODE_SECTION_KEY]);
	if (frozen) {
		frozen.captured = true;
		frozen.mcpServers = cleanMcp;
		frozen.codemode = cleanCodemode;
		for (const ns of liveConnecting) frozen.connectingNamespaces.add(ns);
	}
	applySectionValue(sections, MCP_SERVERS_SECTION_KEY, cleanMcp);
	applySectionValue(sections, CODEMODE_SECTION_KEY, cleanCodemode);
}
