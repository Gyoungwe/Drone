import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { DOMAIN_IDS, DOMAINS } from "@gyoungwe/drone-contracts";
import { trackSkills } from "./capabilities.ts";
import type { IndexedEntry } from "./classify.ts";
import { tokenize } from "./lexical.ts";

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
	via: "auto" | "capability_load" | "named";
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
function clampMaxSkills(maxSkills: number | undefined): number {
	if (typeof maxSkills !== "number" || !Number.isFinite(maxSkills)) return MAX_UNLOCKED_SKILLS_PER_LOAD;
	return Math.min(MAX_UNLOCKED_SKILLS_PER_LOAD, Math.max(1, Math.floor(maxSkills)));
}

function termCounts(tokens: readonly string[]): Map<string, number> {
	const counts = new Map<string, number>();
	for (const token of tokens) counts.set(token, (counts.get(token) ?? 0) + 1);
	return counts;
}

/** Generic terms that alone should not pull an unrelated skill across domains via description overlap. */
const WEAK_RANK_TOKENS = new Set([
	"plan",
	"plans",
	"planning",
	"design",
	"task",
	"work",
	"file",
	"files",
	"data",
	"code",
	"help",
	"check",
	"test",
	"make",
	"build",
	"run",
	"use",
	"计划",
	"方案",
	"任务",
	"规划",
	"设计",
	"数据",
	"文件",
]);

/** Minimum positive BM25/match score required when ranking skills against an explicit query. */
const MIN_SKILL_RANK_SCORE = 0.5;
const CJK_UNIGRAM_RE = /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]$/u;
const DOMAIN_NAME_BY_ID = new Map(DOMAINS.map((domain) => [domain.id, domain.name]));
const MIN_STRONG_IDF = 0.35;

interface SkillDoc {
	entry: IndexedEntry;
	nameCounts: Map<string, number>;
	descCounts: Map<string, number>;
	domainCounts: Map<string, number>;
	docTokens: Set<string>;
	length: number;
}

function buildSkillDoc(entry: IndexedEntry): SkillDoc {
	const nameCounts = termCounts(tokenize(entry.name));
	const descCounts = termCounts(tokenize(`${entry.description} ${entry.brief}`));
	const domainLabel = DOMAIN_NAME_BY_ID.get(entry.domain) ?? "";
	const domainCounts = termCounts(tokenize(`${entry.domain} ${domainLabel}`));
	const docTokens = new Set([...nameCounts.keys(), ...descCounts.keys(), ...domainCounts.keys()]);
	return { entry, nameCounts, descCounts, domainCounts, docTokens, length: Math.max(1, docTokens.size) };
}

function scoreSkillDoc(
	doc: SkillDoc,
	ctx: {
		queryTokens: readonly string[];
		hasMultiTokens: boolean;
		onlyWeakTokens: boolean;
		queryLower: string;
		df: ReadonlyMap<string, number>;
		docCount: number;
		avgLen: number;
	},
): number {
	const k1 = 1.2;
	const b = 0.75;
	let score = 0;
	let strongOrNameMatch = false;
	for (const token of ctx.queryTokens) {
		const isCjkUnigram = CJK_UNIGRAM_RE.test(token);
		const isWeak = WEAK_RANK_TOKENS.has(token);
		const nameHits = doc.nameCounts.get(token) ?? 0;
		const descHits = doc.descCounts.get(token) ?? 0;
		const domainHits = doc.domainCounts.get(token) ?? 0;
		const nonTrivial = !isCjkUnigram || !ctx.hasMultiTokens;
		const strongHit = nonTrivial && (nameHits > 0 || domainHits > 0 || (!isWeak && descHits > 0));
		if (strongHit) strongOrNameMatch = true;
		const freq =
			(nameHits * 3 + descHits * (isWeak ? 0.35 : 1.5) + domainHits * 1.2) * (isCjkUnigram ? 0.2 : 1);
		if (freq <= 0) continue;
		const freqDf = ctx.df.get(token) ?? 0;
		const rawIdf = Math.log(1 + (ctx.docCount - freqDf + 0.5) / (freqDf + 0.5));
		const idf = strongHit ? Math.max(MIN_STRONG_IDF, rawIdf) : rawIdf;
		score += (idf * (freq * (k1 + 1))) / (freq + k1 * (1 - b + (b * doc.length) / ctx.avgLen));
	}
	if (doc.entry.name.toLowerCase().includes(ctx.queryLower)) {
		score += 3;
		strongOrNameMatch = true;
	} else if (
		!ctx.onlyWeakTokens &&
		`${doc.entry.description} ${doc.entry.brief}`.toLowerCase().includes(ctx.queryLower)
	) {
		score += 1.5;
		strongOrNameMatch = true;
	}
	return strongOrNameMatch ? score : 0;
}

/**
 * Rank candidate skills by BM25-weighted term relevance over name, description/brief and domain,
 * returning at most `clampMaxSkills(maxSkills)` (hard cap 3) skills.
 * When a query is provided, applies a positive relevance floor so weak generic words alone cannot
 * promote unrelated skills; returns an empty array when no reliable match exists.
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
	if (!candidates.length) return [];
	if (!query) return candidates.slice(0, limit);

	const queryTokens = [...new Set(tokenize(query))];
	if (!queryTokens.length) return candidates.slice(0, limit);
	const multiTokens = queryTokens.filter((token) => !CJK_UNIGRAM_RE.test(token));
	const significantTokens = multiTokens.length ? multiTokens : queryTokens;
	const onlyWeakTokens = significantTokens.every((token) => WEAK_RANK_TOKENS.has(token));

	const docs = candidates.map(buildSkillDoc);
	const avgLen = docs.reduce((sum, doc) => sum + doc.length, 0) / Math.max(1, docs.length);
	const df = new Map<string, number>();
	for (const token of queryTokens) {
		let count = 0;
		for (const doc of docs) if (doc.docTokens.has(token)) count += 1;
		df.set(token, count);
	}
	const scoreCtx = {
		queryTokens,
		hasMultiTokens: multiTokens.length > 0,
		onlyWeakTokens,
		queryLower: query.toLowerCase(),
		df,
		docCount: docs.length,
		avgLen,
	};
	const ranked = docs
		.map((doc) => ({ entry: doc.entry, score: scoreSkillDoc(doc, scoreCtx) }))
		.filter((item) => item.score >= MIN_SKILL_RANK_SCORE)
		.sort((a, bItem) => bItem.score - a.score || a.entry.name.localeCompare(bItem.entry.name))
		.slice(0, limit)
		.map((item) => item.entry);
	if (ranked.length > 0 || !domainSet || onlyWeakTokens) return ranked;
	// Cross-lingual/topic fallback: when an explicit domain was already routed for a non-weak query
	// (e.g. Chinese topic query against English/vault skills), prefer declared domain skills rather than 0.
	return candidates.filter((entry) => entry.domainSource === "declared").slice(0, limit);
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

/** Unlocks at most Top 2-3 matching skills (hard cap 3) on the branch; tools stay deferred. */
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
	const selectedSkills = options.explicitSkills?.length
		? [...new Set(options.explicitSkills)]
		: rankedSkills.map((entry) => entry.name);
	const record: ExpandedRecord = {
		v: 1,
		action: "load",
		domains: [...wanted],
		skills: selectedSkills,
		via,
		activated: [],
	};
	trackSkills(pi, entries, selectedSkills, () => pi.appendEntry(EXPANDED_ENTRY, record));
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
