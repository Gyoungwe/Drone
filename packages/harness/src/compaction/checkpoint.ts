import type { CompactionIdentifiersResult, UserConstraint } from "./identifiers.ts";
import { escapeXmlPromptText } from "./sanitize.ts";

export const COMPACTION_SECTION_HEADINGS = [
	"## Active work",
	"## Constraints",
	"## Decisions",
	"## Context",
] as const;

export const HARD_FACTS_SUBHEADING = "### Hard facts (verbatim)" as const;

export const COMPACTION_SKELETON_INSTRUCTIONS = [
	"Format the compaction handoff strictly using these exact four top-level Markdown sections (no chronological narrative logs):",
	"",
	"## Active work",
	"- One-screen status: current research question, exact current step, and immediate next step.",
	"### Hard facts (verbatim)",
	"- Verbatim list of every active accession/ID (GSE/GSM/SRR/PRJNA/PMID/DOI/ENSG/rsID), file path, sanitized URL, and key statistical threshold. Never paraphrase, shorten, or drop identifiers.",
	"",
	"## Constraints",
	"- Verbatim user red-line constraints with date tags `[YYYY-MM-DD]` when available. Never soften, merge away, or omit any constraint.",
	"",
	"## Decisions",
	"- Key methodological/parameter decisions with brief rationale.",
	"- Single-line failed attempts formatted as: `✗ <attempt> — don't retry: <reason>`.",
	"",
	"## Context",
	"- Organized strictly by research topic (Data/Samples, Scripts, Artifacts/Outputs); never write a turn-by-turn diary.",
].join("\n");

export interface BuildCompactionCheckpointOptions {
	customInstructions?: string;
	boundedNote?: string;
	protectedStateBlock?: string;
	researchLedgerBlock?: string;
	identifiers?: CompactionIdentifiersResult;
	constraints?: readonly UserConstraint[];
}

function sanitizePromptTagText(value: string): string {
	return escapeXmlPromptText(value);
}

function formatConstraintsPromptBlock(constraints: readonly UserConstraint[] | undefined): string {
	if (!constraints || constraints.length === 0) return "";
	const lines = constraints.map((item) => {
		const text = sanitizePromptTagText(item.text);
		return item.date ? `- [${item.date}] ${text}` : `- ${text}`;
	});
	return [
		"<user_constraints>",
		"Preserve every constraint verbatim under `## Constraints`:",
		...lines,
		"</user_constraints>",
	].join("\n");
}

function formatResearchLedgerPromptBlock(researchLedgerBlock: string | undefined): string {
	const trimmed = researchLedgerBlock?.trim();
	if (!trimmed) return "";
	return [
		"<research_ledger>",
		"Preserve every rejected hypothesis verbatim under `## Decisions` using the `✗ <attempt> — don't retry: <reason>` format, and preserve all `H/F/N` ledger IDs and `currentVerdict` verbatim under `### Hard facts (verbatim)`:",
		sanitizePromptTagText(trimmed),
		"</research_ledger>",
	].join("\n");
}

/**
 * Build structured compaction instructions combining the fixed four-section
 * research handoff skeleton, pre-scanned `<identifiers>`, verbatim user
 * constraints, bounded-input notes, and protected state blocks.
 */
export function buildCompactionCheckpointInstructions(options: BuildCompactionCheckpointOptions): string {
	const parts: string[] = [COMPACTION_SKELETON_INSTRUCTIONS];

	if (options.identifiers?.xml) {
		parts.push(
			"Copy all still-relevant identifiers below verbatim into `### Hard facts (verbatim)` (omit only if explicitly superseded by a newer identifier):",
			options.identifiers.xml,
		);
	}

	const constraintsBlock = formatConstraintsPromptBlock(options.constraints);
	if (constraintsBlock) {
		parts.push(constraintsBlock);
	}

	const ledgerBlock = formatResearchLedgerPromptBlock(options.researchLedgerBlock);
	if (ledgerBlock) {
		parts.push(ledgerBlock);
	}

	const boundedNote = options.boundedNote?.trim();
	if (boundedNote) {
		parts.push(boundedNote);
	}

	const protectedBlock = options.protectedStateBlock?.trim();
	if (protectedBlock) {
		parts.push(protectedBlock);
	}

	const custom = options.customInstructions?.trim();
	if (custom) {
		parts.push(custom);
	}

	return parts.join("\n\n");
}
