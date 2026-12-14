import { join } from "node:path";
import { DOMAINS, type DomainDefinition, OTHER_DOMAIN } from "@gyoungwe/drone-contracts";
import { estTokens } from "../evaporation/estimate.ts";
import type { IndexedEntry } from "./classify.ts";
import { canonicalMcpServerName } from "./entries.ts";

export const DIRECTORY_SKILL = "capability-directory";
/** Token budgets the contract tests hold the router to (T768c / T810ab). */
export const LEVEL0_TOKEN_BUDGET = 400;
export const DOMAIN_TOKEN_BUDGET = 1200;
export const SKILL_CATALOG_TOKEN_BUDGET = 1200;
export const SKILL_BRIEF_CHAR_LIMIT = 350;
const SKILL_DESCRIPTION_LIMIT = 1024;

export function toolNameForProvider(name: string, provider?: string): string {
	return /(?:^|[-_])acp(?:$|[-_])/iu.test(provider ?? "") ? `pi_${name}` : name;
}

/**
 * Conservative token estimate: one token per CJK character, four characters per token otherwise.
 * Pi's own chars/4 estimate undercounts Chinese text, which most of these sections are.
 */
export function estimateTokens(text: string): number {
	return estTokens(text, 1);
}

export function domainFile(indexDir: string, domainId: string): string {
	return join(indexDir, "domains", `${domainId}.md`);
}

/** Domains in table order, with `other` last and only when something landed there. */
export function listedDomains(entries: readonly IndexedEntry[]): DomainDefinition[] {
	const hasOther = entries.some((entry) => entry.domain === OTHER_DOMAIN.id);
	return hasOther ? [...DOMAINS, OTHER_DOMAIN] : [...DOMAINS];
}

function countByDomain(entries: readonly IndexedEntry[]): Map<string, number> {
	const counts = new Map<string, number>();
	for (const entry of entries) counts.set(entry.domain, (counts.get(entry.domain) ?? 0) + 1);
	return counts;
}

/** Level 0: the directory skill's description, which Pi lists in `<available_skills>` every turn. */
export function directoryDescription(entries: readonly IndexedEntry[], provider?: string): string {
	const counts = countByDomain(entries);
	const domains = listedDomains(entries)
		.map((domain) => `${domain.id} ${domain.name}(${counts.get(domain.id) ?? 0})`)
		.join("; ");
	const loadTool = toolNameForProvider("capability_load", provider);
	const searchTool = toolNameForProvider("tool_search", provider);
	const text = `Capability directory by domain; call ${loadTool}({domains:[id]}) to unlock skills and list deferred tools, then use ${searchTool} to load a tool schema. Domains: ${domains}`;
	return text.length > SKILL_DESCRIPTION_LIMIT ? text.slice(0, SKILL_DESCRIPTION_LIMIT) : text;
}

export function directoryBody(entries: readonly IndexedEntry[], indexDir: string): string {
	const counts = countByDomain(entries);
	const rows = listedDomains(entries).map(
		(domain) =>
			`| ${domain.id} | ${domain.name} | ${counts.get(domain.id) ?? 0} | ${domainFile(indexDir, domain.id)} |`,
	);
	return [
		"---",
		`name: ${DIRECTORY_SKILL}`,
		`description: ${JSON.stringify(directoryDescription(entries))}`,
		"---",
		"",
		"# Capability directory",
		"",
		"Skills, tools and MCP servers are grouped into domains. Expand a domain with",
		'`capability_load` (ACP: `pi_capability_load`) with `{domains: ["<id>"]}` lists the domain\'s skills with exact paths and deferred tools.',
		"Use `tool_search` (ACP: `pi_tool_search`) to load a deferred tool schema. Without `capability_load`, read the domain file below directly.",
		"",
		"| id | domain | entries | file |",
		"|---|---|---:|---|",
		...rows,
		"",
	].join("\n");
}

function itemLine(entry: IndexedEntry): string {
	if (entry.kind === "skill") return `- ${entry.name} — ${entry.brief} — ${entry.path ?? ""}`;
	const tools = entry.kind === "tool" ? "" : ` (tools: ${entry.tools.join(", ")})`;
	return `- ${entry.name} — ${entry.brief}${tools}`;
}

function section(title: string, items: readonly IndexedEntry[]): string[] {
	return items.length ? ["", `## ${title}`, ...items.map(itemLine)] : [];
}

/**
 * Level 1: one domain's index. Skills carry exact paths (read them; do not search). When the full list
 * would pass the budget, trailing items are dropped and counted so the section stays under 1,200 tokens.
 */
export function renderDomain(domain: DomainDefinition, entries: readonly IndexedEntry[]): string {
	const own = entries.filter((entry) => entry.domain === domain.id);
	const header = [
		`# ${domain.name} (${domain.id})`,
		"",
		"Each skill is at the exact path shown. Read that SKILL.md directly; do not search for it.",
	];
	const groups: Array<[string, IndexedEntry[]]> = [
		["Skills", own.filter((entry) => entry.kind === "skill")],
		["Tools", own.filter((entry) => entry.kind === "tool")],
		["MCP and connectors", own.filter((entry) => entry.kind === "mcp" || entry.kind === "connector")],
	];
	for (let keep = own.length; keep >= 0; keep -= 1) {
		const text = renderLimited(header, groups, keep, own.length);
		if (estimateTokens(text) <= DOMAIN_TOKEN_BUDGET) return text;
	}
	return header.join("\n");
}

function renderLimited(
	header: readonly string[],
	groups: ReadonlyArray<[string, IndexedEntry[]]>,
	keep: number,
	total: number,
): string {
	const lines = [...header];
	let left = keep;
	for (const [title, items] of groups) {
		const shown = items.slice(0, Math.max(0, left));
		left -= shown.length;
		lines.push(...section(title, shown));
	}
	if (keep < total) lines.push("", `(${total - keep} more entries omitted; see index.json)`);
	if (total === 0) lines.push("", "(no entries yet)");
	return `${lines.join("\n")}\n`;
}

export function hintText(domains: readonly DomainDefinition[], expanded: boolean, provider?: string): string {
	if (domains.length === 0) return "通用问答 · 无需展开专科生信工具域。";
	const names = domains.map((domain) => `【${domain.name}】(${domain.id})`).join("、");
	const loadTool = toolNameForProvider("capability_load", provider);
	const searchTool = toolNameForProvider("tool_search", provider);
	return expanded
		? `已解锁${names}领域的相关 skill。切换领域可用 ${loadTool}，工具 schema 保持延迟加载，需要时用 ${searchTool} 按需搜索。`
		: `这个问题可能属于${names}领域，可用 ${loadTool} 解锁相关 skill 并查看延迟工具，再用 ${searchTool} 按需加载工具 schema。`;
}

/** Compact same-screen hint distinguishing registered MCP servers (with tool count) from configured-only ones. */
export function mcpHintLine(
	entries: readonly IndexedEntry[],
	domains: readonly string[],
	provider?: string,
): string | undefined {
	if (domains.length === 0 || entries.length === 0) return undefined;
	const domainSet = new Set(domains);
	const seen = new Set<string>();
	const registered: IndexedEntry[] = [];
	const configured: IndexedEntry[] = [];
	for (const entry of entries) {
		if (entry.kind !== "mcp" || !domainSet.has(entry.domain)) continue;
		const canon = canonicalMcpServerName(entry.name);
		if (seen.has(canon)) continue;
		seen.add(canon);
		const isReady =
			entry.readiness === "registered" || (entry.readiness === undefined && entry.tools.length > 0);
		if (isReady) registered.push(entry);
		else configured.push(entry);
	}
	if (registered.length === 0 && configured.length === 0) return undefined;
	const searchTool = toolNameForProvider("tool_search", provider);
	const modeOf = (entry: IndexedEntry) =>
		entry.exposure === "codemode"
			? "use codemode"
			: entry.exposure === "direct"
				? "direct"
				: `use ${searchTool}`;
	const readyItems = registered
		.sort((a, b) => a.name.localeCompare(b.name))
		.slice(0, 5)
		.map((entry) => `${entry.name} (${entry.tools.length} tools, ${modeOf(entry)})`);
	const remainingSlots = Math.max(0, 5 - readyItems.length);
	const pendingItems = configured
		.sort((a, b) => a.name.localeCompare(b.name))
		.slice(0, remainingSlots)
		.map((entry) => `${entry.name} (${modeOf(entry)}, 等待注册)`);
	const parts: string[] = [];
	if (readyItems.length > 0) parts.push(`已注册可用 MCP：${readyItems.join("、")}`);
	if (pendingItems.length > 0) parts.push(`已配置等待注册 MCP：${pendingItems.join("、")}`);
	return `${parts.join("；")}。`;
}

/**
 * Render the Top 2-3 unlocked skills (exact SKILL.md paths) and any relevant domain tools/MCP,
 * staying strictly within `DOMAIN_TOKEN_BUDGET` (1,200 tokens).
 */
export function renderUnlockedSelection(
	selectedSkills: readonly IndexedEntry[],
	domains: readonly DomainDefinition[],
	deferredTools: readonly { name: string; description: string }[],
	provider?: string,
): string {
	const title = domains.length
		? domains.map((domain) => `${domain.name} (${domain.id})`).join(", ")
		: "Matched skills";
	const searchTool = toolNameForProvider("tool_search", provider);
	const header = [
		`# ${title}`,
		"",
		"Unlocked top matching skills (exact SKILL.md paths; read directly, do not search):",
		`Tool schemas remain deferred; use ${searchTool} to load a listed tool when needed.`,
	];
	const skillLines = selectedSkills.map((entry) => `- ${entry.name} — ${entry.brief} — ${entry.path ?? ""}`);
	const toolLines = deferredTools.map((entry) => {
		const description = entry.description.replaceAll(/\s+/gu, " ").trim();
		const brief = description.length > 200 ? `${description.slice(0, 199)}…` : description;
		return `- ${toolNameForProvider(entry.name, provider)} — ${brief}`;
	});
	for (let keep = toolLines.length; keep >= 0; keep -= 1) {
		const omitted = toolLines.length - keep;
		const lines = [
			...header,
			"",
			"## Skills",
			...(skillLines.length ? skillLines : ["- No matching skills found."]),
			"",
			"## Deferred tools",
			...(keep ? toolLines.slice(0, keep) : ["- No deferred tools found for this domain."]),
			...(omitted ? [`(${omitted} deferred tools omitted; use ${searchTool} to find them.)`] : []),
		];
		const text = `${lines.join("\n")}\n`;
		if (estimateTokens(text) <= DOMAIN_TOKEN_BUDGET) return text;
	}
	return `${header.join("\n")}\n`;
}
