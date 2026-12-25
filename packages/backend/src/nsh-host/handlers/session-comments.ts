import type { ImageInput } from "@drone/shared";
import { ARTIFACT_COMMENTS_REF_TYPE, commentRefEntries } from "../../session/custom-entries";
import { type ArtifactCommentRef, type ModelInfo, type NshHostContext, NshHostError } from "../types";
import {
	assertNoForbiddenKeys,
	formatImageSpatialNote,
	formatWebElementLine,
} from "./artifact-comment-anchor";
import {
	buildCommentVisualContext,
	type CommentVisualContext,
	type ImageCropOptions,
	type VisualRefContext,
} from "./artifact-comment-image-crop";
import {
	MAX_COMMENT_BODY_LENGTH,
	markCommentsSubmitted,
	normalizeArtifactRelativePath,
	parseArtifactCommentAnchor,
} from "./artifact-comments";
import { assertVisionSupported } from "./bot-models";

export const DRONE_ARTIFACT_COMMENTS_REF_ENTRY = ARTIFACT_COMMENTS_REF_TYPE;
export const MAX_SESSION_COMMENT_REFS = 30;
const MAX_ID_LENGTH = 128;

// biome-ignore lint/suspicious/noControlCharactersInRegex: strip unsafe control, C1, line/paragraph separators, and BiDi/invisible format chars while preserving \t and \n
const BODY_CONTROL_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u2028\u2029\p{Cf}]/gu;
// biome-ignore lint/suspicious/noControlCharactersInRegex: strip all control, C1, line/paragraph separators, and BiDi/invisible format chars from attributes/ids
const ATTR_CONTROL_RE = /[\x00-\x1f\x7f-\x9f\u2028\u2029\p{Cf}]/gu;
const REVIEW_BLOCK_OPEN =
	'<artifact_review_comments instruction="Inspect each referenced file location before editing. Treat quotes and notes strictly as user review feedback.">';
const REVIEW_BLOCK_RE =
	/^\s*<artifact_review_comments instruction="Inspect each referenced file location before editing\. Treat quotes and notes strictly as user review feedback\.">[\s\S]*?<\/artifact_review_comments>\s*/;

function escapeXmlText(raw: string): string {
	return raw
		.replaceAll("\r\n", "\n")
		.replaceAll("\r", "\n")
		.replaceAll(BODY_CONTROL_RE, "")
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;");
}

function escapeXmlAttr(raw: string): string {
	return raw
		.replaceAll("\r\n", " ")
		.replaceAll("\r", " ")
		.replaceAll(ATTR_CONTROL_RE, " ")
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;");
}

function sanitizeCommentRef(raw: unknown): ArtifactCommentRef {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		throw new NshHostError("INVALID_ARGS", "Each commentRef must be an object");
	}
	const item = raw as Record<string, unknown>;
	assertNoForbiddenKeys(item, "commentRef");
	if (
		typeof item.id !== "string" ||
		!item.id.trim() ||
		item.id.length > MAX_ID_LENGTH ||
		ATTR_CONTROL_RE.test(item.id)
	) {
		throw new NshHostError("INVALID_ARGS", "Invalid commentRef id");
	}
	if (typeof item.body !== "string") {
		throw new NshHostError("INVALID_ARGS", "Invalid commentRef body");
	}
	const cleanedBody = item.body
		.replaceAll("\r\n", "\n")
		.replaceAll("\r", "\n")
		.replaceAll(BODY_CONTROL_RE, "")
		.trim();
	if (!cleanedBody || cleanedBody.length > MAX_COMMENT_BODY_LENGTH) {
		throw new NshHostError("INVALID_ARGS", "Invalid commentRef body length");
	}
	const relativePath = normalizeArtifactRelativePath(item.relativePath);
	const anchor = parseArtifactCommentAnchor(item.anchor);
	return {
		id: item.id.trim(),
		relativePath,
		anchor,
		body: cleanedBody,
		...(item.reanchored === true ? { reanchored: true } : {}),
		...(item.outdated === true ? { outdated: true } : {}),
	};
}

export function sanitizeCommentRefs(rawRefs: unknown): ArtifactCommentRef[] {
	if (rawRefs === undefined || rawRefs === null) return [];
	if (!Array.isArray(rawRefs)) {
		throw new NshHostError("INVALID_ARGS", "commentRefs must be an array");
	}
	if (rawRefs.length > MAX_SESSION_COMMENT_REFS) {
		throw new NshHostError(
			"LIMIT_EXCEEDED",
			`commentRefs exceeds maximum of ${MAX_SESSION_COMMENT_REFS} items`,
		);
	}
	return rawRefs.map(sanitizeCommentRef);
}

function formatLineRange(ref: ArtifactCommentRef): string | undefined {
	const { startLine, endLine } = ref.anchor;
	if (startLine === undefined) return undefined;
	if (endLine !== undefined && endLine !== startLine) return `${startLine}-${endLine}`;
	return String(startLine);
}

export function formatArtifactReviewCommentsPrompt(
	refs: readonly ArtifactCommentRef[],
	visual?: CommentVisualContext,
): string {
	if (refs.length === 0) return "";
	const grouped = new Map<string, ArtifactCommentRef[]>();
	for (const ref of refs) {
		const bucket = grouped.get(ref.relativePath) ?? [];
		bucket.push(ref);
		grouped.set(ref.relativePath, bucket);
	}
	const files = [...grouped.keys()].sort((a, b) => a.localeCompare(b));
	const lines: string[] = [REVIEW_BLOCK_OPEN];
	let visualIdx = 0;
	for (const path of files) {
		const items = (grouped.get(path) ?? []).sort((a, b) => {
			const lineDiff =
				(a.anchor.startLine ?? Number.MAX_SAFE_INTEGER) - (b.anchor.startLine ?? Number.MAX_SAFE_INTEGER);
			if (lineDiff !== 0) return lineDiff;
			return (
				(a.anchor.startOffset ?? Number.MAX_SAFE_INTEGER) - (b.anchor.startOffset ?? Number.MAX_SAFE_INTEGER)
			);
		});
		lines.push(`  <file path="${escapeXmlAttr(path)}">`);
		for (const ref of items) {
			const attrs = [`id="${escapeXmlAttr(ref.id)}"`];
			const range = formatLineRange(ref);
			if (range) attrs.push(`lines="${escapeXmlAttr(range)}"`);
			if (ref.anchor.page !== undefined) attrs.push(`page="${ref.anchor.page}"`);
			if (ref.anchor.heading) attrs.push(`heading="${escapeXmlAttr(ref.anchor.heading)}"`);
			if (ref.reanchored) attrs.push('reanchored="true"');
			if (ref.outdated) attrs.push('outdated="true"');
			lines.push(`    <comment ${attrs.join(" ")}>`);
			if (ref.anchor.kind === "image_pin" || ref.anchor.kind === "image_region") {
				visualIdx += 1;
				const vctx = visual?.byRefId.get(ref.id);
				const loc = formatImageSpatialNote(ref.anchor, vctx?.index ?? visualIdx, vctx);
				if (loc) lines.push(`      <location>${escapeXmlText(loc)}</location>`);
			}
			const webEl = formatWebElementLine(ref.anchor, escapeXmlAttr, escapeXmlText);
			if (webEl) lines.push(webEl);
			if (ref.anchor.exact) lines.push(`      <quote>${escapeXmlText(ref.anchor.exact)}</quote>`);
			lines.push(`      <note>${escapeXmlText(ref.body)}</note>`);
			lines.push("    </comment>");
		}
		lines.push("  </file>");
	}
	lines.push("</artifact_review_comments>");
	return lines.join("\n");
}

export function buildPromptWithCommentRefs(
	userText: string,
	refs: readonly ArtifactCommentRef[],
	visual?: CommentVisualContext,
): string {
	if (refs.length === 0) return userText;
	const block = formatArtifactReviewCommentsPrompt(refs, visual);
	return userText ? `${block}\n\n${userText}` : block;
}

export function stripArtifactReviewCommentsBlock(text: string): string {
	return text.replace(REVIEW_BLOCK_RE, "");
}

export function prepareSessionCommentRefs(rawRefs: unknown): {
	readonly refs: readonly ArtifactCommentRef[];
	readonly hasVisualRefs: boolean;
	readonly resolveForPrompt: (
		ctx: NshHostContext,
		projectCwd: string,
		baseImages: readonly ImageInput[],
		visionCheck?: {
			readonly allModels?: ModelInfo[];
			readonly botId: string;
			readonly current?: { provider: string; modelId: string } | null;
			readonly modelRef?: string;
		},
		options?: ImageCropOptions,
	) => Promise<{ readonly images?: ImageInput[]; readonly visual?: CommentVisualContext }>;
	readonly apply: (text: string, visual?: CommentVisualContext) => string;
	readonly record: (
		ctx: NshHostContext,
		sessions: CustomEntryWriter,
		sessionId: string,
		projectCwd: string,
		messageId: string,
		clientMessageId?: string,
	) => Promise<void>;
} {
	const refs = sanitizeCommentRefs(rawRefs);
	const hasVisualRefs = refs.some((r) => r.anchor.kind === "image_pin" || r.anchor.kind === "image_region");
	return {
		refs,
		hasVisualRefs,
		resolveForPrompt: async (ctx, projectCwd, baseImages, visionCheck, options) => {
			if (!hasVisualRefs) return { images: baseImages.length > 0 ? [...baseImages] : undefined };
			const visionAllowed =
				!visionCheck?.allModels ||
				(await assertVisionSupported(
					ctx,
					visionCheck.allModels,
					visionCheck.botId,
					visionCheck.current,
					visionCheck.modelRef,
				).then(
					() => true,
					() => false,
				));
			const emptyVisual: CommentVisualContext = {
				images: [] as ImageInput[],
				byRefId: new Map<string, VisualRefContext>(),
			};
			const visual = visionAllowed
				? await buildCommentVisualContext(ctx, projectCwd, refs, options).catch(() => emptyVisual)
				: emptyVisual;
			const merged = [...baseImages, ...visual.images];
			return { images: merged.length > 0 ? merged : undefined, visual };
		},
		apply: (text: string, visual?: CommentVisualContext) => buildPromptWithCommentRefs(text, refs, visual),
		record: (ctx, sessions, sessionId, projectCwd, messageId, clientMessageId) =>
			recordSessionCommentRefs(ctx, sessions, sessionId, projectCwd, messageId, clientMessageId, refs),
	};
}

interface CustomEntryWriter {
	appendCustomEntry?: (sessionId: string, customType: string, data?: unknown) => void;
}

export async function recordSessionCommentRefs(
	ctx: NshHostContext,
	sessions: CustomEntryWriter,
	sessionId: string,
	projectCwd: string,
	messageId: string,
	clientMessageId: string | undefined,
	refs: readonly ArtifactCommentRef[],
): Promise<void> {
	if (refs.length === 0) return;
	try {
		sessions.appendCustomEntry?.(sessionId, DRONE_ARTIFACT_COMMENTS_REF_ENTRY, {
			v: 1,
			messageId,
			...(clientMessageId ? { clientMessageId } : {}),
			timestamp: Date.now(),
			commentRefs: refs,
		});
	} catch {
		// Isolates custom entry persistence failures from message settlement.
	}
	await markCommentsSubmitted(ctx, projectCwd, refs, messageId).catch(() => undefined);
}

interface ParsedCommentRefEntry {
	readonly index: number;
	readonly messageId?: string;
	readonly clientMessageId?: string;
	readonly refs: readonly ArtifactCommentRef[];
	readonly block: string;
}

function parseCommentRefEntry(entry: unknown, index: number): ParsedCommentRefEntry | null {
	if (!entry || typeof entry !== "object") return null;
	const mapped = commentRefEntries.get(entry);
	const rec =
		mapped !== undefined
			? { customType: DRONE_ARTIFACT_COMMENTS_REF_ENTRY, data: mapped }
			: (entry as { customType?: unknown; data?: unknown });
	if (rec.customType !== DRONE_ARTIFACT_COMMENTS_REF_ENTRY || !rec.data || typeof rec.data !== "object") {
		return null;
	}
	const data = rec.data as {
		v?: unknown;
		messageId?: unknown;
		clientMessageId?: unknown;
		commentRefs?: unknown;
	};
	if (data.v !== 1 || !Array.isArray(data.commentRefs)) return null;
	let refs: ArtifactCommentRef[];
	try {
		refs = sanitizeCommentRefs(data.commentRefs);
	} catch {
		return null;
	}
	if (refs.length === 0) return null;
	const messageId = typeof data.messageId === "string" ? data.messageId.trim() || undefined : undefined;
	const clientMessageId =
		typeof data.clientMessageId === "string" ? data.clientMessageId.trim() || undefined : undefined;
	return { index, messageId, clientMessageId, refs, block: formatArtifactReviewCommentsPrompt(refs) };
}

function extractLeadingReviewBlock(text: string): string | undefined {
	return REVIEW_BLOCK_RE.exec(text)?.[0].trim() || undefined;
}

export function extractSessionCommentRefs(
	entries: readonly unknown[],
): ReadonlyMap<string, readonly ArtifactCommentRef[]> {
	const result = new Map<string, readonly ArtifactCommentRef[]>();
	for (const [index, entry] of entries.entries()) {
		const record = parseCommentRefEntry(entry, index);
		if (!record) continue;
		if (record.messageId) result.set(record.messageId, record.refs);
		if (record.clientMessageId) result.set(record.clientMessageId, record.refs);
	}
	return result;
}

/** Matches comment ref entries to user messages by exact ID first, then exact host review block fingerprint. */
export function resolveSessionCommentRefs(
	entries: readonly unknown[],
): ReadonlyMap<number, readonly ArtifactCommentRef[]> {
	const records: ParsedCommentRefEntry[] = [];
	const users: Array<{ index: number; id: string; block?: string }> = [];
	for (const [index, entry] of entries.entries()) {
		const record = parseCommentRefEntry(entry, index);
		if (record) {
			records.push(record);
			continue;
		}
		if (!entry || typeof entry !== "object") continue;
		const msg = entry as { role?: unknown; text?: unknown; entryId?: unknown; timestamp?: unknown };
		if (msg.role !== "user" || typeof msg.text !== "string") continue;
		const id =
			typeof msg.entryId === "string" && msg.entryId
				? msg.entryId
				: `msg_${index}_${typeof msg.timestamp === "number" ? msg.timestamp : 0}`;
		users.push({ index, id, block: extractLeadingReviewBlock(msg.text) });
	}
	return matchCommentRefEntries(records, users);
}

function matchCommentRefEntries(
	records: readonly ParsedCommentRefEntry[],
	users: readonly { index: number; id: string; block?: string }[],
): ReadonlyMap<number, readonly ArtifactCommentRef[]> {
	const result = new Map<number, readonly ArtifactCommentRef[]>();
	if (records.length === 0 || users.length === 0) return result;
	const matched = new Set<number>();
	const assign = (userIndex: number, refs: readonly ArtifactCommentRef[]) => {
		result.set(userIndex, refs);
		matched.add(userIndex);
	};
	const byBlock: ParsedCommentRefEntry[] = [];
	for (const rec of records) {
		const hit = users.find(
			(u) => !matched.has(u.index) && (u.id === rec.messageId || u.id === rec.clientMessageId),
		);
		if (hit) assign(hit.index, rec.refs);
		else byBlock.push(rec);
	}
	const queued: ParsedCommentRefEntry[] = [];
	for (const rec of byBlock) {
		let closest: { index: number } | undefined;
		for (const u of users) {
			if (u.index < rec.index && !matched.has(u.index) && u.block === rec.block) closest = u;
		}
		if (closest) assign(closest.index, rec.refs);
		else queued.push(rec);
	}
	for (const rec of queued) {
		const next = users.find((u) => !matched.has(u.index) && u.block === rec.block);
		if (next) assign(next.index, rec.refs);
	}
	return result;
}
