import { DOMAIN_IDS, DOMAINS, OTHER_DOMAIN } from "./domains.ts";
import type { CapabilityEntry } from "./entries.ts";

/**
 * Where an entry's domain came from, highest priority first: `model` is a Jev answer at or above the
 * threshold (D2). Entries keep the source so a reindex can report it.
 */
export type DomainSource = "declared" | "override" | "model" | "rule" | "fallback";

export type DomainEngine = "laya-local" | "hosted-jev";

export interface IndexedEntry extends CapabilityEntry {
	domain: string;
	domainSource: DomainSource;
	/** Which decision engine produced `domainSource === "model"`. */
	domainEngine?: DomainEngine;
	/** One-line summary: the summary model's Chinese brief (D3), else the description's first sentence. */
	brief: string;
	/** Problems found while classifying (e.g. an unknown declared domain); stored in the index and warned about. */
	diagnostics?: string[];
}

/** Model-layer results for one entry, already filtered: a Jev domain at or above the threshold, a fresh brief. */
export interface ModelHints {
	domain?: string;
	domainEngine?: DomainEngine;
	brief?: string;
}

const BRIEF_LIMIT = 80;

/** Canonical aliases for legacy or extension-declared domain names not in the 15-domain table. */
export const DOMAIN_ALIASES: Readonly<Record<string, string>> = {
	studio: "lab-engineering",
};

/** Resolve a declared or override domain to a known domain ID (direct match or canonical alias). */
export function resolveKnownDomain(raw: string | undefined): string | undefined {
	if (raw === undefined) return undefined;
	const normalized = raw.trim().toLowerCase();
	if (!normalized) return undefined;
	if (DOMAIN_IDS.has(normalized)) return normalized;
	const aliased = Object.hasOwn(DOMAIN_ALIASES, normalized) ? DOMAIN_ALIASES[normalized] : undefined;
	return aliased !== undefined && DOMAIN_IDS.has(aliased) ? aliased : undefined;
}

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
	const declared = resolveKnownDomain(entry.declaredDomain) !== undefined;
	const override = resolveKnownDomain(overrides[entry.key]) !== undefined;
	return !declared && !override;
}

/** Declared or manual domains that are not in the domain table: reported, never silently dropped. */
function domainDiagnostics(entry: CapabilityEntry, override: string | undefined): string[] {
	const found: string[] = [];
	if (entry.declaredDomain !== undefined && resolveKnownDomain(entry.declaredDomain) === undefined)
		found.push(`unknown declared domain "${entry.declaredDomain}"`);
	if (override !== undefined && resolveKnownDomain(override) === undefined)
		found.push(`unknown override domain "${override}"`);
	return found;
}

function placeEntry(
	entry: CapabilityEntry,
	override: string | undefined,
	hints: ModelHints,
): Pick<IndexedEntry, "domain" | "domainSource" | "domainEngine"> {
	const declared = resolveKnownDomain(entry.declaredDomain);
	if (declared) return { domain: declared, domainSource: "declared" };
	const resolvedOverride = resolveKnownDomain(override);
	if (resolvedOverride) return { domain: resolvedOverride, domainSource: "override" };
	if (hints.domain && DOMAIN_IDS.has(hints.domain)) {
		return {
			domain: hints.domain,
			domainSource: "model",
			...(hints.domainEngine ? { domainEngine: hints.domainEngine } : {}),
		};
	}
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
