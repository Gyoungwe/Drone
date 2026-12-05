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
	/** Problems found while classifying (e.g. an unknown declared domain); stored in the index and warned about. */
	diagnostics?: string[];
}

/** Model-layer results for one entry, already filtered: a Jev domain at or above the threshold, a fresh brief. */
export interface ModelHints {
	domain?: string;
	brief?: string;
}

const BRIEF_LIMIT = 80;

function briefOf(description: string): string {
	const flat = description.replaceAll(/\s+/g, " ").trim();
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
	return entry.kind === "mcp" || entry.kind === "connector" ? "external-apps" : OTHER_DOMAIN.id;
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

/** Declared or manual domains that are not in the domain table: reported, never silently dropped. */
function domainDiagnostics(entry: CapabilityEntry, override: string | undefined): string[] {
	const found: string[] = [];
	if (entry.declaredDomain !== undefined && !DOMAIN_IDS.has(entry.declaredDomain))
		found.push(`unknown declared domain "${entry.declaredDomain}"`);
	if (override !== undefined && !DOMAIN_IDS.has(override))
		found.push(`unknown override domain "${override}"`);
	return found;
}

function placeEntry(
	entry: CapabilityEntry,
	override: string | undefined,
	hints: ModelHints,
): Pick<IndexedEntry, "domain" | "domainSource"> {
	if (entry.declaredDomain && DOMAIN_IDS.has(entry.declaredDomain))
		return { domain: entry.declaredDomain, domainSource: "declared" };
	if (override && DOMAIN_IDS.has(override)) return { domain: override, domainSource: "override" };
	if (hints.domain && DOMAIN_IDS.has(hints.domain)) return { domain: hints.domain, domainSource: "model" };
	const rule = ruleDomain(`${entry.name.replaceAll(/[-_]/g, " ")} ${entry.description} ${entry.origin}`);
	if (rule) return { domain: rule, domainSource: "rule" };
	return { domain: fallbackDomain(entry), domainSource: "fallback" };
}

export function classifyEntry(
	entry: CapabilityEntry,
	overrides: Readonly<Record<string, string>>,
	hints: ModelHints = {},
): IndexedEntry {
	const override = overrides[entry.key];
	const diagnostics = domainDiagnostics(entry, override);
	return {
		...entry,
		brief: hints.brief ?? briefOf(entry.description),
		...placeEntry(entry, override, hints),
		...(diagnostics.length ? { diagnostics } : {}),
	};
}

/** One line per diagnosed entry, for warnings and `/capability-reindex`. */
export function diagnosticLines(entries: readonly IndexedEntry[]): string[] {
	return entries.flatMap((entry) =>
		(entry.diagnostics ?? []).map(
			(problem) => `${entry.key}: ${problem} (known: ${[...DOMAIN_IDS].join(", ")})`,
		),
	);
}
