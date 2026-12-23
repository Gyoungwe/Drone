import { join } from "node:path";
import { DOMAINS, type DomainDefinition, matchIntentGate, OTHER_DOMAIN } from "@gyoungwe/drone-contracts";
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
	return `- ${entry.name} — ${entry.brief}${entry.kind === "tool" ? "" : ` (tools: ${entry.tools.join(", ")})`}`;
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
		["Skills", own.filter((e) => e.kind === "skill")],
		["Tools", own.filter((e) => e.kind === "tool")],
		["MCP and connectors", own.filter((e) => e.kind === "mcp" || e.kind === "connector")],
	];
	for (let keep = own.length; keep >= 0; keep -= 1) {
		const lines = [...header];
		let left = keep;
		for (const [title, items] of groups) {
			const shown = items.slice(0, Math.max(0, left));
			left -= shown.length;
			if (shown.length) lines.push("", `## ${title}`, ...shown.map(itemLine));
		}
		if (keep < own.length) lines.push("", `(${own.length - keep} more entries omitted; see index.json)`);
		if (own.length === 0) lines.push("", "(no entries yet)");
		const text = `${lines.join("\n")}\n`;
		if (estimateTokens(text) <= DOMAIN_TOKEN_BUDGET) return text;
	}
	return header.join("\n");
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

function exposureHint(exposure: IndexedEntry["exposure"], searchTool: string): string {
	return exposure === "codemode" ? "use codemode" : exposure === "direct" ? "direct" : `use ${searchTool}`;
}

function mcpReadiness(entry: IndexedEntry): "ready" | "pending" | "configured" {
	if (entry.readiness === "registered" || (entry.readiness === undefined && entry.tools.length > 0))
		return "ready";
	return entry.readiness === "pending" ? "pending" : "configured";
}

const EXPLICIT_MCP_ACTION_RE =
	/(?:连接|调用|打开|同步|拉取|提交到|用|通过|使用|借助)\s{0,4}.{0,16}(?:\bmcp\b|连接器|connector|浏览器|notion|slack|github|gitlab|飞书|钉钉|galaxy|zotero|playwright|biomcp|tooluniverse|open[-_]?targets|chembl|string[_-]?mcp|benchling|biorender)/iu;

function matchedNamedMcps(prompt: string, entries: readonly IndexedEntry[]): IndexedEntry[] {
	const lower = prompt.toLowerCase();
	return entries.filter((entry) => {
		if (entry.kind !== "mcp" || entry.name.length < 4) return false;
		const rawName = entry.name.toLowerCase();
		const canon = canonicalMcpServerName(entry.name);
		return lower.includes(rawName) || (canon.length >= 4 && lower.includes(canon));
	});
}

/** Compact delta block listing skills newly unlocked on this turn (keeps systemPromptOptions.skills stable). */
export function unlockedSkillsHintBlock(
	entries: readonly IndexedEntry[],
	skillNames: readonly string[],
): string | undefined {
	if (!skillNames.length) return undefined;
	const byName = new Map(
		entries.filter((entry) => entry.kind === "skill").map((entry) => [entry.name, entry]),
	);
	const lines = skillNames.flatMap((name) => {
		const entry = byName.get(name);
		if (!entry) return [];
		const pathSuffix = entry.path ? ` — ${entry.path}` : "";
		return [`- ${entry.name} — ${entry.brief}${pathSuffix}`];
	});
	if (!lines.length) return undefined;
	return `本轮新增解锁技能（按路径直接读取 SKILL.md）：\n${lines.join("\n")}`;
}

/** Compact same-screen hint distinguishing registered, connecting (pending), and configured-only MCP servers. */
export function mcpHintLine(
	entries: readonly IndexedEntry[],
	domains: readonly string[],
	provider?: string,
	options?: { prompt?: string; newlyUnlockedDomains?: readonly string[] },
): string | undefined {
	if (!domains.length || !entries.length) return undefined;
	const byCanon = new Map<string, IndexedEntry>();
	let maxSlots = 5;
	if (options?.prompt !== undefined) {
		if (matchIntentGate(options.prompt)) return undefined;
		maxSlots = 3;
		const named = matchedNamedMcps(options.prompt, entries);
		if (named.length > 0) {
			for (const entry of named) {
				const canon = canonicalMcpServerName(entry.name);
				if (!byCanon.has(canon)) byCanon.set(canon, entry);
			}
		} else if (EXPLICIT_MCP_ACTION_RE.test(options.prompt)) {
			const domainSet = new Set(domains);
			for (const entry of entries) {
				if (entry.kind === "mcp" && domainSet.has(entry.domain)) {
					const canon = canonicalMcpServerName(entry.name);
					if (!byCanon.has(canon)) byCanon.set(canon, entry);
				}
			}
		} else {
			return undefined;
		}
	} else {
		const domainSet = new Set(domains);
		for (const entry of entries) {
			if (entry.kind === "mcp" && domainSet.has(entry.domain)) {
				const canon = canonicalMcpServerName(entry.name);
				if (!byCanon.has(canon)) byCanon.set(canon, entry);
			}
		}
	}
	if (!byCanon.size) return undefined;
	const searchTool = toolNameForProvider("tool_search", provider);
	const all = [...byCanon.values()].sort((a, b) => a.name.localeCompare(b.name));
	const specs: Array<[ReturnType<typeof mcpReadiness>, string, (e: IndexedEntry, m: string) => string]> = [
		["ready", "已注册可用 MCP", (e, m) => `${e.tools.length} tools, ${m}`],
		["pending", "连接中 MCP（可按需等待）", (_e, m) => `${m}, 连接中`],
		["configured", "已配置等待注册 MCP", (_e, m) => `${m}, 等待注册`],
	];
	let slots = maxSlots;
	const parts = specs.flatMap(([state, label, detail]) => {
		const picked = all.filter((e) => mcpReadiness(e) === state).slice(0, slots);
		slots -= picked.length;
		return picked.length
			? [
					`${label}：${picked.map((e) => `${e.name} (${detail(e, exposureHint(e.exposure, searchTool))})`).join("、")}`,
				]
			: [];
	});
	return `${parts.join("；")}。`;
}

function formatCapabilityPointer(entry: IndexedEntry, searchTool: string, provider?: string): string {
	const mode = exposureHint(entry.exposure, searchTool);
	if (entry.kind === "mcp") {
		const r = mcpReadiness(entry);
		const state =
			r === "ready"
				? `${entry.tools.length} tools, ${mode}`
				: `${r === "pending" ? "connecting" : "configured"}, ${mode}`;
		return `- ${entry.name} [mcp__${canonicalMcpServerName(entry.name)}] (${state}) — ${entry.brief}`;
	}
	if (entry.kind === "tool")
		return `- ${toolNameForProvider(entry.name, provider)} (${mode}) — ${entry.brief}`;
	return `- ${entry.name}${entry.tools.length ? ` (${entry.tools.length} tools, ${mode})` : ""} — ${entry.brief}`;
}

/**
 * Render the Top 2-3 unlocked skills (exact SKILL.md paths) and compact domain tool/MCP pointers,
 * staying strictly within `DOMAIN_TOKEN_BUDGET` (1,200 tokens).
 */
export function renderUnlockedSelection(
	selectedSkills: readonly IndexedEntry[],
	domains: readonly DomainDefinition[],
	domainEntries: readonly IndexedEntry[],
	provider?: string,
): string {
	const title = domains.length ? domains.map((d) => `${d.name} (${d.id})`).join(", ") : "Matched skills";
	const searchTool = toolNameForProvider("tool_search", provider);
	const header = [
		`# ${title}`,
		"",
		"Unlocked top matching skills (exact SKILL.md paths; read directly, do not search):",
		`Domain tools & MCP remain deferred; use ${searchTool} or codemode on demand.`,
	];
	const skillLines = selectedSkills.map((e) => `- ${e.name} — ${e.brief} — ${e.path ?? ""}`);
	const seenMcp = new Set<string>();
	const pointerLines = domainEntries.flatMap((entry) => {
		if (entry.kind === "mcp") {
			const canon = canonicalMcpServerName(entry.name);
			if (seenMcp.has(canon)) return [];
			seenMcp.add(canon);
		}
		return [formatCapabilityPointer(entry, searchTool, provider)];
	});
	for (let keep = pointerLines.length; keep >= 0; keep -= 1) {
		const omitted = pointerLines.length - keep;
		const text = `${[
			...header,
			"",
			"## Skills",
			...(skillLines.length ? skillLines : ["- No matching skills found."]),
			"",
			"## Domain tools & MCP",
			...(keep ? pointerLines.slice(0, keep) : ["- No domain tools or MCP servers indexed."]),
			...(omitted ? [`(${omitted} more entries omitted; use ${searchTool} to find them.)`] : []),
		].join("\n")}\n`;
		if (estimateTokens(text) <= DOMAIN_TOKEN_BUDGET) return text;
	}
	return `${header.join("\n")}\n`;
}
