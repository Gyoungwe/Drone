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
