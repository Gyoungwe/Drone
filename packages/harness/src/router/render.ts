import { join } from "node:path";
import type { IndexedEntry } from "./classify.ts";
import { DOMAINS, type DomainDefinition, OTHER_DOMAIN } from "./domains.ts";

export const DIRECTORY_SKILL = "capability-directory";
/** Token budgets the contract tests hold the router to (T768c). */
export const LEVEL0_TOKEN_BUDGET = 400;
export const DOMAIN_TOKEN_BUDGET = 1200;
const SKILL_DESCRIPTION_LIMIT = 1024;

/**
 * Conservative token estimate: one token per CJK character, four characters per token otherwise.
 * Pi's own chars/4 estimate undercounts Chinese text, which most of these sections are.
 */
export function estimateTokens(text: string): number {
	const cjk = text.match(/[\u3000-\u9fff\uac00-\ud7af\uff00-\uffef]/g)?.length ?? 0;
	return cjk + Math.ceil((text.length - cjk) / 4);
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
export function directoryDescription(entries: readonly IndexedEntry[]): string {
	const counts = countByDomain(entries);
	const domains = listedDomains(entries)
		.map((domain) => `${domain.id} ${domain.name}(${counts.get(domain.id) ?? 0})`)
		.join("; ");
	const text = `Capability directory by domain; call capability_load({domains:[id]}) to list a domain's skills, tools and MCP. Domains: ${domains}`;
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
		'`capability_load({domains: ["<id>"]})`: it lists the domain\'s skills with exact paths and',
		"activates the domain's tools. Without that tool, read the domain file below directly.",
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

export function hintText(domains: readonly DomainDefinition[], expanded: boolean): string {
	const names = domains.map((domain) => `【${domain.name}】(${domain.id})`).join("、");
	return expanded
		? `已展开${names}领域，相关 skill 已列出、工具已启用。`
		: `这个问题可能属于${names}领域，可用 capability_load 展开。`;
}
