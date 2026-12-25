import { COMPACTION_SECTION_HEADINGS, HARD_FACTS_SUBHEADING } from "./checkpoint.ts";
import {
	type CompactionIdentifier,
	normalizeConstraintKey,
	sanitizeUrl,
	type UserConstraint,
} from "./identifiers.ts";

export interface FinalizeCompactionSummaryInput {
	summary: string;
	previousSummary?: string;
	identifiers?: readonly (string | CompactionIdentifier)[];
	constraints?: readonly (string | UserConstraint)[];
}

export interface FinalizeCompactionSummaryResult {
	summary: string;
	restoredIdentifiers: string[];
	restoredConstraints: string[];
	healedSections: string[];
}

function escapeRegExp(value: string): string {
	return value.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function updateFenceState(
	trimmed: string,
	fence: string | undefined,
): { fence: string | undefined; isFence: boolean } {
	const match = trimmed.match(/^(`{3,}|~{3,})/);
	if (!match?.[1]) return { fence, isFence: false };
	const ch = match[1][0];
	if (!fence) return { fence: ch, isFence: true };
	return ch === fence ? { fence: undefined, isFence: true } : { fence, isFence: false };
}

function hasSectionHeading(markdown: string, heading: string): boolean {
	const pattern = new RegExp(`^${escapeRegExp(heading)}\\s*$`, "i");
	let fence: string | undefined;
	for (const line of markdown.split(/\r?\n/)) {
		const trimmed = line.trim();
		const state = updateFenceState(trimmed, fence);
		fence = state.fence;
		if (state.isFence || fence) continue;
		if (pattern.test(trimmed)) return true;
	}
	return false;
}

/** Extract bullet item lines under a specific Markdown heading (`## ...` or `### ...`), ignoring fenced code. */
export function parseSectionLines(markdown: string, heading: string): string[] {
	const lines = markdown.split(/\r?\n/);
	const level = heading.startsWith("###") ? 3 : 2;
	const headingPattern = new RegExp(`^${escapeRegExp(heading)}\\s*$`, "i");
	const stopPattern = level === 3 ? /^#{2,3}\s+/ : /^##\s+/;
	const out: string[] = [];
	let active = false;
	let fence: string | undefined;

	for (const line of lines) {
		const trimmed = line.trim();
		const state = updateFenceState(trimmed, fence);
		fence = state.fence;
		if (state.isFence || fence) continue;
		if (headingPattern.test(trimmed)) {
			active = true;
			continue;
		}
		if (active && stopPattern.test(trimmed)) break;
		if (!active) continue;
		const match = trimmed.match(/^[-*]\s+(.+)$/);
		if (match?.[1]) {
			const item = match[1].trim();
			if (item && item !== "(none recorded)") out.push(item);
		}
	}
	return out;
}

function normalizeIdentifierForCheck(raw: string): string {
	const singleLine = raw.replaceAll(/[\r\n]+/g, " ").trim();
	if (/^https?:\/\//i.test(singleLine)) return sanitizeUrl(singleLine);
	return singleLine;
}

function isIdentifierPresent(summary: string, identifier: string): boolean {
	if (summary.includes(identifier)) return true;
	const pmidMatch = identifier.match(/^PMID[:\s]*(\d+)$/i);
	if (pmidMatch?.[1]) {
		return new RegExp(`\\bPMID[:\\s]*${pmidMatch[1]}\\b`, "i").test(summary);
	}
	return false;
}

function isSupersededInSummary(summary: string, identifier: string): boolean {
	const escaped = escapeRegExp(identifier);
	if (new RegExp(`${escaped}[^\\n]{0,80}(?:superseded|replaced\\s+by)`, "i").test(summary)) {
		return true;
	}
	// Detect versioned file path replacement in same directory, e.g. dir/file_v1.csv -> dir/file_v2.csv
	const versioned = identifier.match(/^(.*\/)?([^/]+?)([._-]v)(\d+)(\.[A-Za-z0-9.]+)$/);
	if (!versioned) return false;
	const [, dir = "", stem = "", sep = "", verStr = "", ext = ""] = versioned;
	const oldVersion = Number.parseInt(verStr, 10);
	if (!Number.isFinite(oldVersion)) return false;
	const siblingPattern = new RegExp(
		`${escapeRegExp(dir)}${escapeRegExp(stem)}${escapeRegExp(sep)}(\\d+)${escapeRegExp(ext)}`,
		"g",
	);
	for (const match of summary.matchAll(siblingPattern)) {
		const nextVersion = Number.parseInt(match[1] ?? "", 10);
		if (Number.isFinite(nextVersion) && nextVersion > oldVersion) return true;
	}
	return false;
}

function collectExpectedIdentifiers(input: FinalizeCompactionSummaryInput): string[] {
	const seen = new Set<string>();
	const ordered: string[] = [];

	const add = (raw: string) => {
		const value = normalizeIdentifierForCheck(raw);
		if (!value) return;
		const key = /^pmid[:\s]*\d+$/i.test(value) ? value.replace(/^pmid[:\s]*/i, "pmid:") : value;
		if (seen.has(key)) return;
		seen.add(key);
		ordered.push(value);
	};

	if (input.previousSummary) {
		for (const line of parseSectionLines(input.previousSummary, HARD_FACTS_SUBHEADING)) {
			add(line);
		}
	}
	for (const entry of input.identifiers ?? []) {
		add(typeof entry === "string" ? entry : entry.value);
	}
	return ordered;
}

function parseConstraintEntry(raw: string): UserConstraint {
	const cleaned = raw.replaceAll(/[\r\n]+/g, " ").trim();
	const dated = cleaned.match(/^\[(\d{4}-\d{2}-\d{2})\]\s*(.+)$/);
	if (dated?.[1] && dated[2]) {
		return { date: dated[1], text: dated[2].trim() };
	}
	return { text: cleaned };
}

function collectExpectedConstraints(input: FinalizeCompactionSummaryInput): UserConstraint[] {
	const dedup = new Map<string, UserConstraint>();
	const add = (entry: UserConstraint) => {
		const key = normalizeConstraintKey(entry.text);
		if (!key) return;
		const existing = dedup.get(key);
		if (!existing) {
			dedup.set(key, entry);
		} else if (!existing.date && entry.date) {
			dedup.set(key, { text: existing.text, date: entry.date });
		}
	};

	if (input.previousSummary) {
		for (const line of parseSectionLines(input.previousSummary, "## Constraints")) {
			add(parseConstraintEntry(line));
		}
	}
	for (const entry of input.constraints ?? []) {
		add(
			typeof entry === "string"
				? parseConstraintEntry(entry)
				: {
						...(entry.date ? { date: entry.date } : {}),
						text: entry.text.replaceAll(/[\r\n]+/g, " ").trim(),
					},
		);
	}
	return [...dedup.values()];
}

function isConstraintPresent(summary: string, constraint: UserConstraint): boolean {
	const key = normalizeConstraintKey(constraint.text);
	if (!key) return true;
	const sectionLines = parseSectionLines(summary, "## Constraints");
	return sectionLines.some((line) => {
		const norm = normalizeConstraintKey(line);
		return norm === key || norm.includes(key);
	});
}

function healSkeletonSections(summary: string): { text: string; healed: string[] } {
	let text = summary.trim();
	const healed: string[] = [];

	if (!hasSectionHeading(text, "## Active work")) {
		text = text ? `## Active work\n${text}` : "## Active work\n- (none recorded)";
		healed.push("## Active work");
	}

	for (const heading of COMPACTION_SECTION_HEADINGS.slice(1)) {
		if (!hasSectionHeading(text, heading)) {
			text = `${text}\n\n${heading}\n- (none recorded)`;
			healed.push(heading);
		}
	}

	return { text, healed };
}

function findHeadingLineIndex(
	lines: readonly string[],
	pattern: RegExp,
	start = 0,
	end = lines.length,
): number {
	let fence: string | undefined;
	for (let i = start; i < end; i++) {
		const trimmed = lines[i]?.trim() ?? "";
		const state = updateFenceState(trimmed, fence);
		fence = state.fence;
		if (state.isFence || fence) continue;
		if (pattern.test(trimmed)) return i;
	}
	return -1;
}

function insertBeforeTrailingBlanks(
	lines: string[],
	startIdx: number,
	endIdx: number,
	formatted: readonly string[],
): string {
	const slice = lines.slice(startIdx + 1, endIdx);
	const placeholderIdx = slice.findIndex((l) => l.trim() === "- (none recorded)");
	if (placeholderIdx >= 0) {
		lines.splice(startIdx + 1 + placeholderIdx, 1, ...formatted);
		return lines.join("\n");
	}
	let insertAt = endIdx;
	while (insertAt > startIdx + 1 && lines[insertAt - 1]?.trim() === "") insertAt -= 1;
	lines.splice(insertAt, 0, ...formatted);
	return lines.join("\n");
}

function insertBulletsUnderHeading(
	markdown: string,
	heading: string,
	bullets: readonly string[],
	subHeading?: string,
): string {
	if (bullets.length === 0) return markdown;
	const lines = markdown.split(/\r?\n/);
	const headingIdx = findHeadingLineIndex(lines, new RegExp(`^${escapeRegExp(heading)}\\s*$`, "i"));
	if (headingIdx < 0) return markdown;
	const nextHeading = findHeadingLineIndex(lines, /^##\s+/, headingIdx + 1);
	const sectionEnd = nextHeading >= 0 ? nextHeading : lines.length;
	const formatted = bullets.map((item) => `- ${item.replaceAll(/[\r\n]+/g, " ").trim()}`);
	if (!subHeading) return insertBeforeTrailingBlanks(lines, headingIdx, sectionEnd, formatted);

	const subIdx = findHeadingLineIndex(
		lines,
		new RegExp(`^${escapeRegExp(subHeading)}\\s*$`, "i"),
		headingIdx + 1,
		sectionEnd,
	);
	if (subIdx < 0) {
		let insertAt = sectionEnd;
		while (insertAt > headingIdx + 1 && lines[insertAt - 1]?.trim() === "") insertAt -= 1;
		lines.splice(insertAt, 0, "", subHeading, ...formatted);
		return lines.join("\n");
	}
	const nextSub = findHeadingLineIndex(lines, /^#{2,3}\s+/, subIdx + 1, sectionEnd);
	return insertBeforeTrailingBlanks(lines, subIdx, nextSub >= 0 ? nextSub : sectionEnd, formatted);
}

/**
 * Deterministically verify and heal a compaction summary across rounds:
 * - ensures the four-section research handoff skeleton is intact when active;
 * - restores any verbatim hard identifiers dropped by the summarizer model;
 * - restores any dropped user red-line constraints idempotently without duplication.
 */
export function finalizeCompactionSummary(
	input: FinalizeCompactionSummaryInput,
): FinalizeCompactionSummaryResult {
	const expectedIdentifiers = collectExpectedIdentifiers(input);
	const expectedConstraints = collectExpectedConstraints(input);
	const hasAnySkeletonHeading = COMPACTION_SECTION_HEADINGS.some((h) => hasSectionHeading(input.summary, h));

	if (
		expectedIdentifiers.length === 0 &&
		expectedConstraints.length === 0 &&
		!input.previousSummary?.trim() &&
		!hasAnySkeletonHeading
	) {
		return {
			summary: input.summary,
			restoredIdentifiers: [],
			restoredConstraints: [],
			healedSections: [],
		};
	}

	const { text: healedText, healed: healedSections } = healSkeletonSections(input.summary);
	const restoredIdentifiers: string[] = [];
	for (const id of expectedIdentifiers) {
		if (!isIdentifierPresent(healedText, id) && !isSupersededInSummary(healedText, id)) {
			restoredIdentifiers.push(id);
		}
	}

	const restoredConstraints: string[] = [];
	const constraintLinesToInsert: string[] = [];
	for (const constraint of expectedConstraints) {
		if (!isConstraintPresent(healedText, constraint)) {
			const formatted = constraint.date ? `[${constraint.date}] ${constraint.text}` : constraint.text;
			restoredConstraints.push(constraint.text);
			constraintLinesToInsert.push(formatted);
		}
	}

	let nextSummary = insertBulletsUnderHeading(
		healedText,
		"## Active work",
		restoredIdentifiers,
		HARD_FACTS_SUBHEADING,
	);
	nextSummary = insertBulletsUnderHeading(nextSummary, "## Constraints", constraintLinesToInsert);

	return {
		summary: nextSummary,
		restoredIdentifiers,
		restoredConstraints,
		healedSections,
	};
}
