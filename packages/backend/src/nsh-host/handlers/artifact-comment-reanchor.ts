import { isAbsolute } from "node:path";
import search from "approx-string-match";
import { type ArtifactComment, type ArtifactCommentAnchor, NshHostError } from "../types";

// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional control-character rejection
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const CONTEXT_WINDOW = 32;
const FUZZY_SEARCH_RADIUS = 4_000;
const FULL_TEXT_FUZZY_LIMIT = 8_000;
const MAX_FUZZY_EXACT_LENGTH = 400;
const MAX_EXACT_OCCURRENCES = 500;
const MAX_FUZZY_ERROR_RATIO = 0.25;

export interface ReanchorBatchResult {
	readonly comments: ArtifactComment[];
	readonly changed: boolean;
	readonly reanchoredCount: number;
	readonly outdatedCount: number;
}
type OffsetSpan = { readonly startOffset: number; readonly endOffset: number };
type SingleResult = {
	readonly comment: ArtifactComment;
	readonly changed: boolean;
	readonly reanchored: boolean;
	readonly outdated: boolean;
};

export function normalizeArtifactRelativePath(raw: unknown): string {
	if (typeof raw !== "string") throw new NshHostError("INVALID_PATH", "Invalid relativePath");
	const s = raw.trim();
	const bad =
		!s ||
		s.length > 512 ||
		CONTROL_CHAR_RE.test(s) ||
		isAbsolute(s) ||
		s.startsWith("/") ||
		s.startsWith("\\") ||
		/^[A-Za-z]:/.test(s);
	if (bad) throw new NshHostError("INVALID_PATH", "Invalid artifact relativePath");
	const parts = s.replaceAll("\\", "/").replace(/^\.\//, "").split("/");
	if (parts.some((p) => !p || p === "." || p === ".."))
		throw new NshHostError("INVALID_PATH", "Artifact relativePath cannot traverse directories");
	return parts.join("/");
}

export function optInt(val: unknown, field: string, min: number): number | undefined {
	if (val === undefined) return undefined;
	if (typeof val !== "number" || !Number.isSafeInteger(val) || val < min)
		throw new NshHostError("INVALID_ARGS", `Invalid anchor ${field}`);
	return val;
}
export function optText(val: unknown, field: string, max: number): string | undefined {
	if (val === undefined) return undefined;
	if (typeof val !== "string" || val.includes("\0") || val.length > max)
		throw new NshHostError("INVALID_ARGS", `Invalid anchor ${field}`);
	return val;
}
function buildLineStarts(text: string): number[] {
	if (!text) return [];
	const starts = [0];
	for (let i = 0; i < text.length; i += 1) {
		if (text.charCodeAt(i) === 10 && i + 1 < text.length) starts.push(i + 1);
	}
	return starts;
}
function offsetToLine(lineStarts: readonly number[], offset: number): number {
	if (lineStarts.length === 0) return 1;
	const clamped = Math.max(0, offset);
	let lo = 0;
	let hi = lineStarts.length - 1;
	while (lo <= hi) {
		const mid = (lo + hi) >>> 1;
		if ((lineStarts[mid] ?? 0) <= clamped) lo = mid + 1;
		else hi = mid - 1;
	}
	return Math.max(1, hi + 1);
}

function lineRangeToOffsets(
	text: string,
	lineStarts: readonly number[],
	startLine: number,
	endLine: number,
): OffsetSpan | null {
	if (startLine < 1 || endLine < startLine || endLine > lineStarts.length) return null;
	const startOffset = lineStarts[startLine - 1];
	if (startOffset === undefined) return null;
	let endOffset = endLine < lineStarts.length ? (lineStarts[endLine] ?? text.length) : text.length;
	if (endOffset > startOffset && text.charCodeAt(endOffset - 1) === 10) endOffset -= 1;
	if (endOffset > startOffset && text.charCodeAt(endOffset - 1) === 13) endOffset -= 1;
	return { startOffset, endOffset };
}

function overlapRatio(actual: string, expected: string, fromEnd: boolean): number {
	if (!expected) return 0;
	const len = Math.min(actual.length, expected.length);
	let matched = 0;
	for (let i = 0; i < len; i += 1) {
		const a = fromEnd ? actual.charCodeAt(actual.length - 1 - i) : actual.charCodeAt(i);
		const b = fromEnd ? expected.charCodeAt(expected.length - 1 - i) : expected.charCodeAt(i);
		if (a === b) matched += 1;
		else break;
	}
	return matched / expected.length;
}

function scoreCandidate(
	text: string,
	span: OffsetSpan,
	anchor: ArtifactCommentAnchor,
	expectedOffset: number,
): number {
	const before = text.slice(Math.max(0, span.startOffset - CONTEXT_WINDOW), span.startOffset);
	const after = text.slice(span.endOffset, span.endOffset + CONTEXT_WINDOW);
	const pScore = anchor.prefix ? overlapRatio(before, anchor.prefix, true) : 0;
	const sScore = anchor.suffix ? overlapRatio(after, anchor.suffix, false) : 0;
	const prox = 1 - Math.min(1, Math.abs(span.startOffset - expectedOffset) / Math.max(text.length, 1));
	return pScore + sScore + prox * 0.25;
}
function expectedOffsetFor(
	text: string,
	lineStarts: readonly number[],
	anchor: ArtifactCommentAnchor,
): number {
	if (anchor.startOffset !== undefined) return Math.min(Math.max(0, anchor.startOffset), text.length);
	if (anchor.startLine !== undefined && lineStarts.length > 0)
		return lineStarts[Math.min(Math.max(0, anchor.startLine - 1), lineStarts.length - 1)] ?? 0;
	return 0;
}
function matchesContext(text: string, span: OffsetSpan, anchor: ArtifactCommentAnchor): boolean {
	if (
		anchor.prefix &&
		text.slice(Math.max(0, span.startOffset - anchor.prefix.length), span.startOffset) !== anchor.prefix
	)
		return false;
	if (anchor.suffix && text.slice(span.endOffset, span.endOffset + anchor.suffix.length) !== anchor.suffix)
		return false;
	return true;
}

function tryLevel1Exact(
	text: string,
	lineStarts: readonly number[],
	anchor: ArtifactCommentAnchor,
	exact: string,
): OffsetSpan | null {
	if (
		anchor.startOffset !== undefined &&
		anchor.endOffset !== undefined &&
		anchor.startOffset >= 0 &&
		anchor.endOffset >= anchor.startOffset &&
		anchor.endOffset <= text.length &&
		text.slice(anchor.startOffset, anchor.endOffset) === exact
	) {
		const span = { startOffset: anchor.startOffset, endOffset: anchor.endOffset };
		if (matchesContext(text, span, anchor)) return span;
	}
	if (anchor.startLine !== undefined) {
		const span = lineRangeToOffsets(text, lineStarts, anchor.startLine, anchor.endLine ?? anchor.startLine);
		if (!span) return null;
		const slice = text.slice(span.startOffset, span.endOffset);
		if (slice === exact && matchesContext(text, span, anchor)) return span;
		const idx = slice.indexOf(exact);
		if (idx >= 0) {
			const inner = { startOffset: span.startOffset + idx, endOffset: span.startOffset + idx + exact.length };
			if (matchesContext(text, inner, anchor)) return inner;
		}
	}
	return null;
}

function tryLevel2ContextSearch(
	text: string,
	anchor: ArtifactCommentAnchor,
	exact: string,
	expectedOffset: number,
): OffsetSpan | null {
	let best: OffsetSpan | null = null;
	let bestScore = -1;
	for (let cursor = 0, hits = 0; cursor <= text.length && hits < MAX_EXACT_OCCURRENCES; hits += 1) {
		const idx = text.indexOf(exact, cursor);
		if (idx < 0) break;
		const span: OffsetSpan = { startOffset: idx, endOffset: idx + exact.length };
		const score = scoreCandidate(text, span, anchor, expectedOffset);
		if (score > bestScore) {
			bestScore = score;
			best = span;
		}
		cursor = idx + 1;
	}
	return best;
}

function tryLevel3FuzzySearch(
	text: string,
	anchor: ArtifactCommentAnchor,
	exact: string,
	expectedOffset: number,
): OffsetSpan | null {
	if (!exact || exact.length > MAX_FUZZY_EXACT_LENGTH) return null;
	const maxErrors = Math.max(1, Math.floor(exact.length * MAX_FUZZY_ERROR_RATIO));
	const wStart = text.length <= FULL_TEXT_FUZZY_LIMIT ? 0 : Math.max(0, expectedOffset - FUZZY_SEARCH_RADIUS);
	const wEnd =
		text.length <= FULL_TEXT_FUZZY_LIMIT
			? text.length
			: Math.min(text.length, expectedOffset + exact.length + FUZZY_SEARCH_RADIUS);
	let best: OffsetSpan | null = null;
	let bestErrors = Number.POSITIVE_INFINITY;
	let bestScore = -1;
	for (const match of search(text.slice(wStart, wEnd), exact, maxErrors)) {
		if (match.errors / exact.length > MAX_FUZZY_ERROR_RATIO) continue;
		const span: OffsetSpan = { startOffset: wStart + match.start, endOffset: wStart + match.end };
		const score = scoreCandidate(text, span, anchor, expectedOffset);
		if (match.errors < bestErrors || (match.errors === bestErrors && score > bestScore)) {
			bestErrors = match.errors;
			bestScore = score;
			best = span;
		}
	}
	return best;
}

function buildUpdatedAnchor(
	text: string,
	lineStarts: readonly number[],
	anchor: ArtifactCommentAnchor,
	span: OffsetSpan,
	fileSha256: string,
): ArtifactCommentAnchor {
	const prefix = text.slice(Math.max(0, span.startOffset - CONTEXT_WINDOW), span.startOffset);
	const suffix = text.slice(span.endOffset, span.endOffset + CONTEXT_WINDOW);
	return {
		...anchor,
		startLine: offsetToLine(lineStarts, span.startOffset),
		endLine: offsetToLine(lineStarts, Math.max(span.startOffset, span.endOffset - 1)),
		startOffset: span.startOffset,
		endOffset: span.endOffset,
		...(prefix ? { prefix } : {}),
		...(suffix ? { suffix } : {}),
		fileSha256,
	};
}

const makeResult = (
	comment: ArtifactComment,
	changed: boolean,
	reanchored: boolean,
	outdated: boolean,
): SingleResult => ({ comment, changed, reanchored, outdated });
const restoreActive = (c: ArtifactComment): ArtifactComment["status"] =>
	c.status !== "outdated" ? c.status : c.submittedMessageId ? "submitted" : "draft";
function markOutdated(comment: ArtifactComment, now: number): SingleResult {
	if (comment.status === "resolved") return makeResult(comment, false, false, false);
	const changed = comment.status !== "outdated";
	const next = changed ? { ...comment, status: "outdated" as const, updatedAt: now } : comment;
	return makeResult(next, changed, false, true);
}
function reanchorNonQuote(
	lineStarts: readonly number[],
	fileSha256: string,
	comment: ArtifactComment,
	now: number,
): SingleResult {
	const { anchor } = comment;
	if (anchor.kind === "page" || anchor.kind === "image" || anchor.startLine === undefined) {
		const changed = anchor.fileSha256 !== fileSha256;
		const next = changed ? { ...comment, anchor: { ...anchor, fileSha256 }, updatedAt: now } : comment;
		return makeResult(next, changed, false, comment.status === "outdated");
	}
	const endLine = anchor.endLine ?? anchor.startLine;
	if (anchor.startLine >= 1 && endLine >= anchor.startLine && endLine <= lineStarts.length) {
		const status = restoreActive(comment);
		const changed = anchor.fileSha256 !== fileSha256 || status !== comment.status;
		const next = changed
			? { ...comment, status, anchor: { ...anchor, fileSha256 }, updatedAt: now }
			: comment;
		return makeResult(next, changed, false, false);
	}
	return markOutdated(comment, now);
}

function reanchorSingle(
	text: string,
	lineStarts: readonly number[],
	fileSha256: string,
	comment: ArtifactComment,
	now: number,
): SingleResult {
	const { anchor } = comment;
	if (anchor.fileSha256 && anchor.fileSha256 === fileSha256)
		return makeResult(comment, false, false, comment.status === "outdated");
	if (!anchor.exact) return reanchorNonQuote(lineStarts, fileSha256, comment, now);
	const level1 = tryLevel1Exact(text, lineStarts, anchor, anchor.exact);
	if (level1) {
		const nextAnchor = buildUpdatedAnchor(text, lineStarts, anchor, level1, fileSha256);
		return makeResult(
			{ ...comment, status: restoreActive(comment), anchor: nextAnchor, updatedAt: now },
			true,
			false,
			false,
		);
	}
	const expected = expectedOffsetFor(text, lineStarts, anchor);
	const moved =
		tryLevel2ContextSearch(text, anchor, anchor.exact, expected) ??
		tryLevel3FuzzySearch(text, anchor, anchor.exact, expected);
	if (moved) {
		const nextAnchor = buildUpdatedAnchor(text, lineStarts, anchor, moved, fileSha256);
		return makeResult(
			{ ...comment, status: restoreActive(comment), reanchored: true, anchor: nextAnchor, updatedAt: now },
			true,
			true,
			false,
		);
	}
	return markOutdated(comment, now);
}

export function reanchorComments(
	text: string,
	fileSha256: string,
	comments: readonly ArtifactComment[],
	now = Date.now(),
): ReanchorBatchResult {
	const lineStarts = buildLineStarts(text);
	const nextComments: ArtifactComment[] = [];
	let changed = false;
	let reanchoredCount = 0;
	let outdatedCount = 0;
	for (const comment of comments) {
		const res = reanchorSingle(text, lineStarts, fileSha256, comment, now);
		nextComments.push(res.comment);
		if (res.changed) changed = true;
		if (res.reanchored) reanchoredCount += 1;
		if (res.outdated) outdatedCount += 1;
	}
	return { comments: nextComments, changed, reanchoredCount, outdatedCount };
}
