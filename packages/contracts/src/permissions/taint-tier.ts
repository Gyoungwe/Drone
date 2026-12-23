/**
 * CaMeL-style three-tier provenance classification for child/subagent outputs and taint propagation.
 *
 * - `internal`: Pure local/workspace/user-authored execution with no external data ingestion.
 * - `curated_api`: Read-only structured scientific public database queries (`bio_db`, `omics_fetch`,
 *   `literature_search`, `citation_verify`). Suppresses noisy `[UNTRUSTED_CHILD_DATA_START]` fences
 *   on verified receipts while STILL enforcing all `taint-guard` gates (no bypass of fullAccess bash,
 *   egress, or privileged writes).
 * - `untrusted`: Arbitrary web scraping, full-text PDF reading, unknown external MCP, remote SSH
 *   output, or unsigned receipts. Enforces all 5 prompt-injection gates including delimited fences.
 */

export type TaintTrustTier = "internal" | "curated_api" | "untrusted";

export const CURATED_API_TOOL_NAMES: ReadonlySet<string> = new Set([
	"bio_db",
	"omics_fetch",
	"literature_search",
	"citation_verify",
]);

export const UNTRUSTED_DATA_START = "[UNTRUSTED_CHILD_DATA_START]";
export const UNTRUSTED_DATA_END = "[UNTRUSTED_CHILD_DATA_END]";
export const UNTRUSTED_MARKER_REPLACEMENT = "[redacted-marker]";

/**
 * Linear O(N) regex matching unpaired (lone) UTF-16 surrogates under `/u`. Stripping these
 * before `ZERO_WIDTH_OR_FORMAT_RE` prevents a stripped character from fusing adjacent lone
 * surrogates (e.g. `\uDB40\u200B\uDC01` -> `\u{E0001}`) into a fresh `Default_Ignorable_Code_Point`
 * that could bypass single-pass marker matching.
 */
const LONE_SURROGATE_RE = /\p{Surrogate}+/gu;

/**
 * Linear O(N) character-class regex stripping zero-width, Unicode format (`Cf`), and
 * `Default_Ignorable_Code_Point` characters (e.g. U+FE00, U+034F) used to split forged markers.
 */
export const ZERO_WIDTH_OR_FORMAT_RE =
	/[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF\p{Cf}\p{Default_Ignorable_Code_Point}]+/gu;

/**
 * Linear O(N) regex matching forged `UNTRUSTED_CHILD_DATA` delimiters including fullwidth
 * brackets (`［`/`］`). Opening whitespace is only matched when anchored by an opening bracket,
 * avoiding quadratic O(N^2) backtracking on long whitespace runs.
 */
export const UNTRUSTED_MARKER_RE =
	/(?:[[［]\s*UNTRUSTED_CHILD_DATA(?:_START|_END)?(?:\s*[\]］])?|UNTRUSTED_CHILD_DATA(?:_START|_END)?(?:\s*[\]］])?)/giu;

/**
 * Neutralize forged prompt-injection fence markers inside untrusted text in linear O(N) time.
 * Uses `replaceAll` (which resets regex matching from index 0) so external `lastIndex` mutation
 * can never bypass sanitization.
 */
export function sanitizeUntrustedText(text: string): string {
	return text
		.replaceAll(LONE_SURROGATE_RE, "")
		.replaceAll(ZERO_WIDTH_OR_FORMAT_RE, "")
		.normalize("NFKC")
		.replaceAll(UNTRUSTED_MARKER_RE, UNTRUSTED_MARKER_REPLACEMENT);
}

const TRUST_TIER_RANK: Readonly<Record<TaintTrustTier, number>> = {
	internal: 0,
	curated_api: 1,
	untrusted: 2,
};

export function parseTrustTier(value: unknown): TaintTrustTier | undefined {
	if (value === "internal" || value === "curated_api" || value === "untrusted") return value;
	return undefined;
}

/**
 * Returns true ONLY for exact allowlisted structured read-only scientific database tool sources
 * (optionally prefixed with `tool:`). Never matches file paths, PDFs, URLs, web_search, or arbitrary MCPs.
 */
export function isCuratedApiSource(source: string): boolean {
	const normalized = source
		.trim()
		.toLowerCase()
		.replace(/^tool:/u, "");
	return CURATED_API_TOOL_NAMES.has(normalized);
}

/** Monotonically combine trust tiers (untrusted > curated_api > internal). */
export function mergeTrustTiers(...tiers: readonly (TaintTrustTier | undefined)[]): TaintTrustTier {
	let worst: TaintTrustTier = "internal";
	for (const tier of tiers) {
		if (!tier) continue;
		if (TRUST_TIER_RANK[tier] > TRUST_TIER_RANK[worst]) worst = tier;
	}
	return worst;
}

export interface TrustTierInput {
	readonly tainted?: boolean;
	readonly taintSources?: readonly string[];
	readonly trustTier?: TaintTrustTier;
}

/**
 * Resolve effective CaMeL trust tier with strict fail-closed monotonicity:
 * - Explicit `untrusted` or any non-allowlisted source always yields `untrusted`.
 * - Non-empty sources that are ALL allowlisted curated APIs yield `curated_api`.
 * - Empty sources with explicit `curated_api` yield `curated_api`; with `tainted: true` only, fail-closed `untrusted`.
 */
export function resolveTrustTier(input: TrustTierInput | undefined): TaintTrustTier {
	if (!input) return "internal";
	const explicit = parseTrustTier(input.trustTier);
	if (explicit === "untrusted") return "untrusted";
	const sources = Array.isArray(input.taintSources)
		? input.taintSources.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
		: [];
	if (sources.length > 0) {
		return sources.every(isCuratedApiSource) ? "curated_api" : "untrusted";
	}
	if (explicit === "curated_api") return "curated_api";
	return input.tainted === true ? "untrusted" : "internal";
}
