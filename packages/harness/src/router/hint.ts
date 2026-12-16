import { DOMAINS, isMetaConversation } from "@gyoungwe/drone-contracts";
import { matchCustomDomainAliases } from "../custom-override/runtime.ts";
import type { IndexedEntry } from "./classify.ts";

export interface RuleHint {
	domains: string[];
	/** 0.9 for a strong topic or a named skill, 0.5 for broad context words only. */
	confidence: number;
	strength: "strong" | "weak" | "meta";
	category?: "meta-conversation";
}

const MAX_HINT_DOMAINS = 2;
const STRONG = 0.9;
const WEAK = 0.5;
/** Bare names shorter than this, or without a separator, are too common to count as naming a skill. */
const MIN_BARE_NAME = 5;

/** D4 rule layer: strong topic hits first, then custom aliases, then broad words; at most two domains. */
export function ruleHint(
	prompt: string,
	domainAliases?: Readonly<Record<string, readonly string[]>>,
): RuleHint | undefined {
	const strong = DOMAINS.filter((domain) => domain.strong.test(prompt)).map((domain) => domain.id);
	const custom = domainAliases ? matchCustomDomainAliases(prompt, domainAliases) : [];
	const combinedStrong = [...new Set([...strong, ...custom])];
	if (combinedStrong.length)
		return { domains: combinedStrong.slice(0, MAX_HINT_DOMAINS), confidence: STRONG, strength: "strong" };
	if (isMetaConversation(prompt))
		return { domains: [], confidence: 0.95, strength: "meta", category: "meta-conversation" };
	const weak = DOMAINS.filter((domain) => domain.weak?.test(prompt)).map((domain) => domain.id);
	return weak.length
		? { domains: weak.slice(0, MAX_HINT_DOMAINS), confidence: WEAK, strength: "weak" }
		: undefined;
}

function escapeRegExp(text: string): string {
	return text.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const EXPANDED_SKILL = /^<skill name="([^"]+)" location="[^"]+">\n[\s\S]*?\n<\/skill>(?:\n\n)?/;

/** Pi expands `/skill:x args` into a `<skill>` block before this hook; split it back into name and user text. */
export function splitPrompt(prompt: string): { invoked?: string; text: string } {
	const match = prompt.match(EXPANDED_SKILL);
	return match ? { invoked: match[1], text: prompt.slice(match[0].length) } : { text: prompt };
}

/**
 * D7: skills the user named this turn — `/skill:x` (raw, or already expanded by Pi) or the skill's name
 * written out. Returns the indexed skill entries, so callers get their domains.
 */
export function namedSkills(prompt: string, entries: readonly IndexedEntry[]): IndexedEntry[] {
	const { invoked, text } = splitPrompt(prompt);
	const explicit = new Set([...text.matchAll(/(?:^|\s)\/skill:([A-Za-z0-9._-]+)/g)].map((match) => match[1]));
	if (invoked) explicit.add(invoked);
	return entries.filter((entry) => {
		if (entry.kind !== "skill") return false;
		if (explicit.has(entry.name)) return true;
		if (entry.name.length < MIN_BARE_NAME || !/[-_]/.test(entry.name)) return false;
		return new RegExp(`(?:^|[^A-Za-z0-9_-])${escapeRegExp(entry.name)}(?![A-Za-z0-9_-])`, "i").test(text);
	});
}
