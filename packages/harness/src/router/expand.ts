import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { IndexedEntry } from "./classify.ts";
import { DOMAIN_IDS } from "./domains.ts";

/** Custom entry recording expanded domains and unlocked skills on the session branch (`pi.appendEntry`, never in context). */
export const EXPANDED_ENTRY = "drone-capability-expanded";
/** Hard upper bound on skills unlocked in a single `capability_load` call (SkillsBench Top 2-3 optimum). */
export const MAX_UNLOCKED_SKILLS_PER_LOAD = 3;

export type ExpandAction = "load" | "unload" | "reset";

export interface ExpandedRecord {
	v: 1;
	action?: ExpandAction;
	domains: string[];
	skills?: string[];
	via: "capability_load" | "named";
	activated: string[];
}

interface BranchEntry {
	type: string;
	customType?: string;
	data?: unknown;
}

function isExpandedRecord(value: unknown): value is ExpandedRecord {
	if (typeof value !== "object" || value === null) return false;
	const record = value as Record<string, unknown>;
	return record.v === 1 && Array.isArray(record.domains);
}

/** Clamp requested `maxSkills` into `[1, MAX_UNLOCKED_SKILLS_PER_LOAD]` (default 3). */
export function clampMaxSkills(maxSkills: number | undefined): number {
	if (typeof maxSkills !== "number" || !Number.isFinite(maxSkills)) return MAX_UNLOCKED_SKILLS_PER_LOAD;
	return Math.min(MAX_UNLOCKED_SKILLS_PER_LOAD, Math.max(1, Math.floor(maxSkills)));
}

function tokenize(text: string): string[] {
	const lower = text.toLowerCase();
	const tokens: string[] = [];
	for (const match of lower.matchAll(/[a-z0-9][a-z0-9_-]*/gu)) {
		const word = match[0];
		tokens.push(word);
		if (word.includes("-") || word.includes("_")) {
			for (const part of word.split(/[-_]+/u)) if (part.length >= 2) tokens.push(part);
		}
	}
	const cjk = lower.match(/[\u4e00-\u9fff]+/gu) ?? [];
	for (const seq of cjk) {
		for (let i = 0; i < seq.length; i += 1) {
			tokens.push(seq[i] ?? "");
			if (i + 1 < seq.length) tokens.push(seq.slice(i, i + 2));
		}
	}
	return tokens.filter(Boolean);
}

function termCounts(tokens: readonly string[]): Map<string, number> {
	const counts = new Map<string, number>();
	for (const token of tokens) counts.set(token, (counts.get(token) ?? 0) + 1);
	return counts;
}

/**
 * Rank candidate skills by BM25-weighted term relevance over name, description/brief and domain,
 * returning at most `clampMaxSkills(maxSkills)` (hard cap 3) skills.
 */
export function rankSkills(
	entries: readonly IndexedEntry[],
	options: { domains?: readonly string[]; query?: string; maxSkills?: number },
): IndexedEntry[] {
	const domainSet = options.domains?.length ? new Set(options.domains) : undefined;
	const candidates = entries.filter(
		(entry) => entry.kind === "skill" && (!domainSet || domainSet.has(entry.domain)),
	);
	const limit = clampMaxSkills(options.maxSkills);
	const query = options.query?.trim() ?? "";
	if (!query || candidates.length <= 1) return candidates.slice(0, limit);

	const queryTokens = [...new Set(tokenize(query))];
	if (!queryTokens.length) return candidates.slice(0, limit);

	const docs = candidates.map((entry) => {
		const nameCounts = termCounts(tokenize(entry.name));
		const descCounts = termCounts(tokenize(`${entry.description} ${entry.brief}`));
		const domainCounts = termCounts(tokenize(entry.domain));
		const docTokens = new Set([...nameCounts.keys(), ...descCounts.keys(), ...domainCounts.keys()]);
		return { entry, nameCounts, descCounts, domainCounts, docTokens, length: Math.max(1, docTokens.size) };
	});
	const avgLen = docs.reduce((sum, doc) => sum + doc.length, 0) / Math.max(1, docs.length);
	const df = new Map<string, number>();
	for (const token of queryTokens) {
		let count = 0;
		for (const doc of docs) if (doc.docTokens.has(token)) count += 1;
		df.set(token, count);
	}
	const queryLower = query.toLowerCase();
	const k1 = 1.2;
	const b = 0.75;
	const scored = docs.map((doc) => {
		let score = 0;
		for (const token of queryTokens) {
			const freq =
				(doc.nameCounts.get(token) ?? 0) * 3 +
				(doc.descCounts.get(token) ?? 0) * 1.5 +
				(doc.domainCounts.get(token) ?? 0);
			if (freq <= 0) continue;
			const idf = Math.log(1 + (docs.length - (df.get(token) ?? 0) + 0.5) / ((df.get(token) ?? 0) + 0.5));
			score += (idf * (freq * (k1 + 1))) / (freq + k1 * (1 - b + (b * doc.length) / avgLen));
		}
		if (doc.entry.name.toLowerCase().includes(queryLower)) score += 3;
		else if (`${doc.entry.description} ${doc.entry.brief}`.toLowerCase().includes(queryLower)) score += 1.5;
		return { entry: doc.entry, score };
	});
	scored.sort((a, bItem) => bItem.score - a.score || a.entry.name.localeCompare(bItem.entry.name));
	return scored.slice(0, limit).map((item) => item.entry);
}

/** Domains expanded on this branch: rebuilt from the branch each time, so `/tree` and forks stay correct. */
export function expandedDomains(branch: readonly BranchEntry[]): Set<string> {
	const domains = new Set<string>();
	for (const entry of branch) {
		if (entry.type !== "custom" || entry.customType !== EXPANDED_ENTRY || !isExpandedRecord(entry.data))
			continue;
		const action = entry.data.action ?? "load";
		if (action === "reset") {
			domains.clear();
		} else if (action === "unload") {
			if (!entry.data.skills?.length) {
				for (const id of entry.data.domains) if (typeof id === "string") domains.delete(id);
			}
		} else {
			for (const id of entry.data.domains) if (typeof id === "string") domains.add(id);
		}
	}
	return domains;
}

/**
 * Active unlocked skill names on this branch, replaying `load` / `unload` / `reset` records in order.
 * Never dumps an entire domain: legacy records without `skills` are capped to `MAX_UNLOCKED_SKILLS_PER_LOAD`.
 */
export function unlockedSkills(
	branch: readonly BranchEntry[],
	entries: readonly IndexedEntry[] = [],
): Set<string> {
	const active = new Set<string>();
	const domainSkills = new Map<string, string[]>();
	for (const item of entries) {
		if (item.kind !== "skill") continue;
		const list = domainSkills.get(item.domain) ?? [];
		list.push(item.name);
		domainSkills.set(item.domain, list);
	}
	for (const entry of branch) {
		if (entry.type !== "custom" || entry.customType !== EXPANDED_ENTRY || !isExpandedRecord(entry.data))
			continue;
		const action = entry.data.action ?? "load";
		const listed = Array.isArray(entry.data.skills)
			? entry.data.skills.filter((s): s is string => typeof s === "string" && s.length > 0)
			: [];
		if (action === "reset") {
			active.clear();
		} else if (action === "unload") {
			if (listed.length) {
				for (const name of listed) active.delete(name);
			} else {
				for (const id of entry.data.domains) {
					for (const name of domainSkills.get(id) ?? []) active.delete(name);
				}
			}
		} else if (listed.length) {
			for (const name of listed) active.add(name);
		} else {
			for (const id of entry.data.domains) {
				for (const name of (domainSkills.get(id) ?? []).slice(0, MAX_UNLOCKED_SKILLS_PER_LOAD))
					active.add(name);
			}
		}
	}
	return active;
}

export function assertDomainIds(ids: readonly string[]): void {
	const unknown = ids.filter((id) => !DOMAIN_IDS.has(id));
	if (unknown.length)
		throw new Error(
			`Unknown capability domain(s): ${unknown.join(", ")}. Known: ${[...DOMAIN_IDS].join(", ")}`,
		);
}

function entryMatchesQuery(
	entry: IndexedEntry,
	queryLower: string,
	queryTokens: ReadonlySet<string>,
): boolean {
	const haystack = `${entry.name} ${entry.description} ${entry.brief} ${entry.domain} ${entry.tools.join(" ")}`;
	if (haystack.toLowerCase().includes(queryLower)) return true;
	for (const token of tokenize(haystack)) {
		if (queryTokens.has(token)) return true;
	}
	return false;
}

function inferQueryDomains(
	entries: readonly IndexedEntry[],
	query: string,
	rankedSkills: readonly IndexedEntry[],
): string[] {
	const trimmed = query.trim();
	if (!trimmed) return [];
	const queryLower = trimmed.toLowerCase();
	const queryTokens = new Set(tokenize(trimmed));
	const inferred = new Set<string>();
	for (const skill of rankedSkills) {
		if (entryMatchesQuery(skill, queryLower, queryTokens)) inferred.add(skill.domain);
	}
	for (const entry of entries) {
		if (entry.kind !== "skill" && entryMatchesQuery(entry, queryLower, queryTokens)) {
			inferred.add(entry.domain);
		}
	}
	return [...inferred];
}

/**
 * Activates the domains' tools and unlocks at most Top 2-3 matching skills (hard cap 3) on the branch.
 * Permission checks stay in `tool_call`; activation only makes a tool visible.
 */
export function expandDomains(
	pi: ExtensionAPI,
	entries: readonly IndexedEntry[],
	domains: readonly string[],
	via: ExpandedRecord["via"],
	options: { query?: string; maxSkills?: number; explicitSkills?: readonly string[] } = {},
): ExpandedRecord {
	const wanted = new Set(domains);
	const rankedSkills = options.explicitSkills?.length
		? []
		: rankSkills(entries, {
				domains: [...wanted],
				query: options.query,
				maxSkills: options.maxSkills,
			});
	if (wanted.size === 0 && options.query?.trim()) {
		for (const domain of inferQueryDomains(entries, options.query, rankedSkills)) {
			wanted.add(domain);
		}
	}
	const active = pi.getActiveTools();
	const tools = wanted.size
		? entries
				.filter((entry) => wanted.has(entry.domain) && entry.kind !== "skill")
				.flatMap((entry) => entry.tools)
		: [];
	const known = new Set(
		pi
			.getAllTools()
			.filter((tool) => tool.exposure !== "hidden")
			.map((tool) => tool.name),
	);
	const activated = [...new Set(tools)].filter((name) => known.has(name) && !active.includes(name));
	if (activated.length) pi.setActiveTools([...active, ...activated]);
	const selectedSkills = options.explicitSkills?.length
		? [...new Set(options.explicitSkills)]
		: rankedSkills.map((entry) => entry.name);
	const record: ExpandedRecord = {
		v: 1,
		action: "load",
		domains: [...wanted],
		skills: selectedSkills,
		via,
		activated,
	};
	pi.appendEntry(EXPANDED_ENTRY, record);
	return record;
}

/** Record an `unload` or `reset` transition on the branch so completed-stage skills leave the prompt. */
export function unloadCapabilities(
	pi: ExtensionAPI,
	options: { action: "unload" | "reset"; domains?: readonly string[]; skills?: readonly string[] },
): ExpandedRecord {
	const record: ExpandedRecord = {
		v: 1,
		action: options.action,
		domains: options.action === "reset" ? [] : [...new Set(options.domains ?? [])],
		skills: options.action === "reset" ? [] : [...new Set(options.skills ?? [])],
		via: "capability_load",
		activated: [],
	};
	pi.appendEntry(EXPANDED_ENTRY, record);
	return record;
}
