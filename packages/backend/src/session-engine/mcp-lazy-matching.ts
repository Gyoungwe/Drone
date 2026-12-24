import { createRequire } from "node:module";
import { mcpNamespace } from "@earendil-works/pi-mcp";
import { type ExtensionAPI, type McpServerEntry, TOOL_SEARCH_TOOL_NAME } from "./sdk";

const requirePi = createRequire(import.meta.resolve("@earendil-works/pi-coding-agent"));
const piMcpModule: {
	MCP_SERVERS_SECTION: string;
	renderServersSection: (servers: readonly { entry: McpServerEntry }[]) => string | undefined;
} = requirePi("./extensions/mcp/index.js");

export const MCP_SERVERS_SECTION_KEY = piMcpModule.MCP_SERVERS_SECTION;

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

export function matchLazyServersForQuery(
	query: string,
	lazyEntries: readonly McpServerEntry[],
	pi: Pick<ExtensionAPI, "getActiveTools" | "getAllTools">,
): McpServerEntry[] {
	if (lazyEntries.length === 0) return [];
	const trimmed = query.trim().toLowerCase();
	if (!trimmed) return [...lazyEntries];
	const effective = trimmed.startsWith("select:") ? trimmed.slice(7).trim() : trimmed;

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
	return targeted.length > 0 ? targeted : [...lazyEntries];
}

export function matchLazyServerForToolName(
	toolName: string,
	lazyEntries: readonly McpServerEntry[],
): McpServerEntry[] {
	if (RESOURCE_TOOLS.has(toolName)) return [...lazyEntries];
	if (!toolName.startsWith("mcp__")) return [];
	const rest = toolName.slice(5);
	const sepIdx = rest.indexOf("__");
	if (sepIdx <= 0) return [];
	const ns = normalizeToken(`mcp__${rest.slice(0, sepIdx)}`);
	return lazyEntries.filter((entry) => normalizeToken(mcpNamespace(entry.name)) === ns);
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
