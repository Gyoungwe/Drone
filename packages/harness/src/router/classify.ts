import { DOMAIN_IDS, DOMAINS, OTHER_DOMAIN } from "./domains.ts";
import type { CapabilityEntry } from "./entries.ts";

/**
 * Where an entry's domain came from, highest priority first: `model` is a Jev answer at or above the
 * threshold (D2). Entries keep the source so a reindex can report it.
 */
export type DomainSource = "declared" | "override" | "model" | "rule" | "fallback";

export interface IndexedEntry extends CapabilityEntry {
	domain: string;
	domainSource: DomainSource;
	/** One-line summary: the summary model's Chinese brief (D3), else the description's first sentence. */
	brief: string;
}

/** Model-layer results for one entry, already filtered: a Jev domain at or above the threshold, a fresh brief. */
export interface ModelHints {
	domain?: string;
	brief?: string;
}

const BRIEF_LIMIT = 80;

function briefOf(description: string): string {
	const flat = description.replace(/\s+/g, " ").trim();
	const sentence = flat.match(/^(.+?[。！？.!?])(?:\s|$)/)?.[1] ?? flat;
	return sentence.length > BRIEF_LIMIT ? `${sentence.slice(0, BRIEF_LIMIT - 1)}…` : sentence;
}

/** Best domain by keyword: strong hits outweigh weak ones; ties keep the table order. */
function ruleDomain(text: string): string | undefined {
	let best: { id: string; score: number } | undefined;
	for (const domain of DOMAINS) {
		const score = (domain.strong.test(text) ? 2 : 0) + (domain.weak?.test(text) ? 1 : 0);
		if (score > 0 && (!best || score > best.score)) best = { id: domain.id, score };
	}
	return best?.id;
}

function fallbackDomain(entry: CapabilityEntry): string {
	return entry.kind === "mcp" || entry.kind === "connector" ? "external" : OTHER_DOMAIN.id;
}

/** Entries Jev is asked about: those without a declared or manual domain. */
export function needsModelDomain(
	entry: CapabilityEntry,
	overrides: Readonly<Record<string, string>>,
): boolean {
	const declared = entry.declaredDomain !== undefined && DOMAIN_IDS.has(entry.declaredDomain);
	const override = overrides[entry.key];
	return !declared && !(override !== undefined && DOMAIN_IDS.has(override));
}

export function classifyEntry(
	entry: CapabilityEntry,
	overrides: Readonly<Record<string, string>>,
	hints: ModelHints = {},
): IndexedEntry {
	const brief = hints.brief ?? briefOf(entry.description);
	if (entry.declaredDomain && DOMAIN_IDS.has(entry.declaredDomain))
		return { ...entry, brief, domain: entry.declaredDomain, domainSource: "declared" };
	const override = overrides[entry.key];
	if (override && DOMAIN_IDS.has(override))
		return { ...entry, brief, domain: override, domainSource: "override" };
	if (hints.domain && DOMAIN_IDS.has(hints.domain))
		return { ...entry, brief, domain: hints.domain, domainSource: "model" };
	const rule = ruleDomain(`${entry.name.replace(/[-_]/g, " ")} ${entry.description} ${entry.origin}`);
	if (rule) return { ...entry, brief, domain: rule, domainSource: "rule" };
	return { ...entry, brief, domain: fallbackDomain(entry), domainSource: "fallback" };
}
