import { randomUUID } from "node:crypto";
import {
	type LiteratureAnnotation,
	type LiteratureAnnotationColor,
	type LiteratureAnnotationKind,
	type LiteratureAnnotationRect,
	NshHostError,
} from "../types";

export const MAX_ANNOTATION_RECTS = 64;
const MAX_TEXT_LENGTH = 4_000;
const RECT_OVERFLOW_EPSILON = 1.001;
const KINDS = new Set<LiteratureAnnotationKind>(["highlight", "area", "note", "underline", "bookmark"]);
const COLORS = new Set<LiteratureAnnotationColor>(["yellow", "green", "blue", "pink", "purple"]);
const EMPTY_QUOTE_KINDS = new Set<LiteratureAnnotationKind>(["area", "note", "bookmark"]);

function clamp01(value: number): number {
	return Math.min(1, Math.max(0, value));
}

function round4(value: number): number {
	return Math.round(value * 10_000) / 10_000;
}

function parseSingleRect(raw: unknown): LiteratureAnnotationRect {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		throw new NshHostError("INVALID_ARGS", "Invalid annotation rect");
	}
	const { x, y, w, h } = raw as Record<string, unknown>;
	const vals = [x, y, w, h];
	if (vals.some((v) => typeof v !== "number" || !Number.isFinite(v))) {
		throw new NshHostError("INVALID_ARGS", "Annotation rect coordinates must be finite numbers");
	}
	const [nx, ny, nw, nh] = vals as [number, number, number, number];
	if (
		nx < 0 ||
		nx > 1 ||
		ny < 0 ||
		ny > 1 ||
		nw < 0 ||
		nw > 1 ||
		nh < 0 ||
		nh > 1 ||
		nx + nw > RECT_OVERFLOW_EPSILON ||
		ny + nh > RECT_OVERFLOW_EPSILON
	) {
		throw new NshHostError("INVALID_ARGS", "Annotation rect coordinates out of [0, 1] bounds");
	}
	const cx = round4(clamp01(nx));
	const cy = round4(clamp01(ny));
	return {
		x: cx,
		y: cy,
		w: round4(Math.min(clamp01(nw), 1 - cx)),
		h: round4(Math.min(clamp01(nh), 1 - cy)),
	};
}

export function parseRects(
	raw: unknown,
	kind: LiteratureAnnotationKind,
): readonly LiteratureAnnotationRect[] | undefined {
	if (raw === undefined) {
		if (kind === "area") {
			throw new NshHostError("INVALID_ARGS", "Area annotation requires at least one non-empty rect");
		}
		return undefined;
	}
	if (!Array.isArray(raw)) throw new NshHostError("INVALID_ARGS", "Annotation rects must be an array");
	if (raw.length > MAX_ANNOTATION_RECTS) {
		throw new NshHostError("INVALID_ARGS", `Annotation rects cannot exceed ${MAX_ANNOTATION_RECTS} items`);
	}
	const rects = raw.map(parseSingleRect);
	if (kind === "area" && !rects.some((r) => r.w > 0 && r.h > 0)) {
		throw new NshHostError("INVALID_ARGS", "Area annotation requires at least one rect with positive area");
	}
	return rects.length ? rects : undefined;
}

export function computeSortIndex(page: number, rects?: readonly LiteratureAnnotationRect[]): string {
	let anchorY = 0;
	let anchorX = 0;
	if (rects && rects.length > 0) {
		let best = rects[0] as LiteratureAnnotationRect;
		for (let i = 1; i < rects.length; i += 1) {
			const cur = rects[i] as LiteratureAnnotationRect;
			if (cur.y < best.y || (cur.y === best.y && cur.x < best.x)) best = cur;
		}
		anchorY = best.y;
		anchorX = best.x;
	}
	const p = String(Math.max(1, Math.trunc(page))).padStart(5, "0");
	const y = String(Math.min(10_000, Math.max(0, Math.round(anchorY * 10_000)))).padStart(5, "0");
	const x = String(Math.min(10_000, Math.max(0, Math.round(anchorX * 10_000)))).padStart(5, "0");
	return `${p}|${y}|${x}`;
}

export function sortAnnotations(items: readonly LiteratureAnnotation[]): LiteratureAnnotation[] {
	return [...items].sort((a, b) => a.sortIndex.localeCompare(b.sortIndex) || a.createdAt - b.createdAt);
}

function parseStoredRects(raw: unknown): readonly LiteratureAnnotationRect[] | undefined {
	if (raw === undefined) return undefined;
	if (!Array.isArray(raw)) throw new NshHostError("INVALID_DATA", "Corrupted annotation rects");
	const out: LiteratureAnnotationRect[] = [];
	for (const entry of raw) {
		if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
			throw new NshHostError("INVALID_DATA", "Corrupted annotation rect entry");
		}
		const { x, y, w, h } = entry as Record<string, unknown>;
		if (
			typeof x !== "number" ||
			typeof y !== "number" ||
			typeof w !== "number" ||
			typeof h !== "number" ||
			!Number.isFinite(x) ||
			!Number.isFinite(y) ||
			!Number.isFinite(w) ||
			!Number.isFinite(h)
		) {
			throw new NshHostError("INVALID_DATA", "Corrupted annotation rect coordinates");
		}
		out.push({ x, y, w, h });
	}
	return out.length ? out : undefined;
}

export function normalizeStoredAnnotation(raw: unknown): LiteratureAnnotation {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		throw new NshHostError("INVALID_DATA", "Invalid literature annotation entry");
	}
	const item = raw as Record<string, unknown>;
	const page =
		typeof item.page === "number" && Number.isSafeInteger(item.page) && item.page >= 1 ? item.page : 1;
	const rects = parseStoredRects(item.rects);
	const sortIndex =
		typeof item.sortIndex === "string" && item.sortIndex.trim()
			? item.sortIndex.trim()
			: computeSortIndex(page, rects);
	const rawComment =
		typeof item.comment === "string"
			? item.comment.trim()
			: typeof item.note === "string"
				? item.note.trim()
				: "";
	return {
		id: String(item.id ?? ""),
		paperId: String(item.paperId ?? ""),
		page,
		kind: (KINDS.has(item.kind as LiteratureAnnotationKind)
			? item.kind
			: "highlight") as LiteratureAnnotationKind,
		color: (COLORS.has(item.color as LiteratureAnnotationColor)
			? item.color
			: "yellow") as LiteratureAnnotationColor,
		...(rects?.length ? { rects } : {}),
		sortIndex,
		quote: typeof item.quote === "string" ? item.quote : "",
		...(rawComment ? { comment: rawComment, note: rawComment } : {}),
		createdAt: typeof item.createdAt === "number" ? item.createdAt : 0,
		updatedAt: typeof item.updatedAt === "number" ? item.updatedAt : 0,
	};
}

function parseField<T extends string>(val: unknown, allowed: Set<T>, label: string): T {
	if (typeof val !== "string" || !allowed.has(val as T)) {
		throw new NshHostError("INVALID_ARGS", `Invalid annotation ${label}`);
	}
	return val as T;
}

function parsePage(value: unknown): number {
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
		throw new NshHostError("INVALID_ARGS", "Invalid annotation page");
	}
	return value;
}

function parseText(value: unknown, field: string, allowEmpty: boolean): string {
	if (typeof value !== "string") throw new NshHostError("INVALID_ARGS", `Invalid annotation ${field}`);
	const trimmed = value.trim();
	if (!allowEmpty && !trimmed) throw new NshHostError("INVALID_ARGS", `Missing annotation ${field}`);
	if (trimmed.length > MAX_TEXT_LENGTH) {
		throw new NshHostError("INVALID_ARGS", `Annotation ${field} exceeds ${MAX_TEXT_LENGTH} characters`);
	}
	return trimmed;
}

function resolveCommentPatch(
	input: Record<string, unknown>,
	fallback: string | undefined,
): string | undefined {
	const hasComment = input.comment !== undefined;
	const hasNote = input.note !== undefined;
	if (hasComment && hasNote) {
		const nextComment = parseText(input.comment, "comment", true) || undefined;
		const nextNote = parseText(input.note, "note", true) || undefined;
		if (fallback !== undefined && nextComment === fallback && nextNote !== nextComment) {
			return nextNote;
		}
		return nextComment;
	}
	if (hasComment) return parseText(input.comment, "comment", true) || undefined;
	if (hasNote) return parseText(input.note, "note", true) || undefined;
	return fallback;
}

export function requireAnnotationInputObject(rawInput: unknown): Record<string, unknown> {
	if (!rawInput || typeof rawInput !== "object" || Array.isArray(rawInput)) {
		throw new NshHostError("INVALID_ARGS", "Annotation payload must be an object");
	}
	return rawInput as Record<string, unknown>;
}

export function buildCreatedAnnotation(
	paperId: string,
	input: Record<string, unknown>,
	existingId: string | undefined,
	now: number,
): LiteratureAnnotation {
	const kind = parseField(input.kind, KINDS, "kind");
	const color = parseField(input.color, COLORS, "color");
	const page = parsePage(input.page);
	const rects = parseRects(input.rects, kind);
	const quote = parseText(input.quote ?? "", "quote", EMPTY_QUOTE_KINDS.has(kind));
	const comment = resolveCommentPatch(input, undefined);
	return {
		id: existingId ?? randomUUID(),
		paperId,
		page,
		kind,
		color,
		...(rects ? { rects } : {}),
		sortIndex: computeSortIndex(page, rects),
		quote,
		...(comment ? { comment, note: comment } : {}),
		createdAt: now,
		updatedAt: now,
	};
}

export function buildUpdatedAnnotation(
	cur: LiteratureAnnotation,
	input: Record<string, unknown>,
	now: number,
): LiteratureAnnotation {
	const kind = input.kind !== undefined ? parseField(input.kind, KINDS, "kind") : cur.kind;
	const color = input.color !== undefined ? parseField(input.color, COLORS, "color") : cur.color;
	const page = input.page !== undefined ? parsePage(input.page) : cur.page;
	const rects = input.rects !== undefined ? parseRects(input.rects, kind) : parseRects(cur.rects, kind);
	const quote = parseText(
		input.quote !== undefined ? input.quote : cur.quote,
		"quote",
		EMPTY_QUOTE_KINDS.has(kind),
	);
	const comment = resolveCommentPatch(input, cur.comment ?? cur.note);
	return {
		id: cur.id,
		paperId: cur.paperId,
		page,
		kind,
		color,
		...(rects ? { rects } : {}),
		sortIndex: computeSortIndex(page, rects),
		quote,
		...(comment ? { comment, note: comment } : {}),
		createdAt: cur.createdAt,
		updatedAt: now,
	};
}
