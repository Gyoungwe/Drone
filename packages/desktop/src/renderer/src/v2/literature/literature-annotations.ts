import { type RefObject, useCallback, useEffect, useMemo, useState } from "react";
import { findSnippetRange } from "../knowledge/use-reader-highlights";

export type AnnotationMode = "none" | "highlight" | "underline" | "text";
export type UnderlineWidth = 1 | 2 | 3;

export interface MorandiColor {
	id: string;
	hex: string;
	labelZh: string;
	labelEn: string;
}

/** 5 色莫兰迪柔和默认色板。 */
export const MORANDI_PALETTE: readonly MorandiColor[] = [
	{ id: "sage", hex: "#C8D5B9", labelZh: "雾灰绿", labelEn: "Sage Mist" },
	{ id: "rose", hex: "#E2C2B9", labelZh: "灰粉玫瑰", labelEn: "Dusty Rose" },
	{ id: "oat", hex: "#E6D5B8", labelZh: "暖燕麦", labelEn: "Warm Oat" },
	{ id: "slate", hex: "#B8C9D9", labelZh: "雾霾蓝", labelEn: "Slate Mist" },
	{ id: "lilac", hex: "#CEC6D8", labelZh: "淡烟紫", labelEn: "Smoke Lilac" },
] as const;

export const UNDERLINE_WIDTHS: readonly UnderlineWidth[] = [1, 2, 3] as const;

export interface AnnotationToolState {
	mode: AnnotationMode;
	highlightColor: string;
	underlineColor: string;
	underlineWidth: UnderlineWidth;
}

export const DEFAULT_ANNOTATION_TOOL: AnnotationToolState = {
	mode: "none",
	highlightColor: MORANDI_PALETTE[0]?.hex ?? "#C8D5B9",
	underlineColor: MORANDI_PALETTE[3]?.hex ?? "#B8C9D9",
	underlineWidth: 2,
};

export interface LiteratureAnnotation {
	id: string;
	path: string;
	pageOrRange: string;
	kind: "highlight" | "underline" | "text";
	text: string;
	note?: string;
	color: string;
	width?: UnderlineWidth;
	createdAt: number;
}

const ANNOTATIONS_KEY = "drone:v2:lit:annotations";

function readAllAnnotations(): Record<string, LiteratureAnnotation[]> {
	try {
		if (typeof localStorage === "undefined") return {};
		const raw = localStorage.getItem(ANNOTATIONS_KEY);
		if (!raw) return {};
		const parsed: unknown = JSON.parse(raw);
		return parsed && typeof parsed === "object" && !Array.isArray(parsed)
			? (parsed as Record<string, LiteratureAnnotation[]>)
			: {};
	} catch {
		return {};
	}
}

function isValidAnnotation(item: unknown): item is LiteratureAnnotation {
	if (!item || typeof item !== "object") return false;
	const rec = item as Partial<LiteratureAnnotation>;
	return (
		typeof rec.id === "string" &&
		rec.id.length > 0 &&
		(rec.kind === "highlight" || rec.kind === "underline" || rec.kind === "text") &&
		typeof rec.pageOrRange === "string" &&
		typeof rec.text === "string" &&
		typeof rec.color === "string" &&
		rec.color.length > 0
	);
}

function writeAllAnnotations(map: Record<string, LiteratureAnnotation[]>): void {
	try {
		if (typeof localStorage !== "undefined") localStorage.setItem(ANNOTATIONS_KEY, JSON.stringify(map));
	} catch {
		// ignore quota errors
	}
}

export function readPaperAnnotations(path: string): LiteratureAnnotation[] {
	const list = readAllAnnotations()[path];
	return Array.isArray(list) ? list.filter(isValidAnnotation) : [];
}

function savePaperAnnotations(path: string, list: LiteratureAnnotation[]): void {
	const map = readAllAnnotations();
	map[path] = list;
	writeAllAnnotations(map);
}

function colorSlotId(hex: string): string {
	const match = MORANDI_PALETTE.find((c) => c.hex.toLowerCase() === hex.toLowerCase());
	return match?.id ?? "sage";
}

function highlightRegistryName(item: LiteratureAnnotation): string | null {
	const slot = colorSlotId(item.color);
	if (item.kind === "highlight") return `drone-lit-hl-${slot}`;
	if (item.kind === "underline") return `drone-lit-ul-${slot}-w${item.width ?? 2}`;
	return null;
}

const ALL_REGISTRY_NAMES: readonly string[] = [
	...MORANDI_PALETTE.map((c) => `drone-lit-hl-${c.id}`),
	...MORANDI_PALETTE.flatMap((c) => UNDERLINE_WIDTHS.map((w) => `drone-lit-ul-${c.id}-w${w}`)),
];

function applyAnnotationHighlights(
	root: HTMLElement | null,
	annotations: readonly LiteratureAnnotation[],
): void {
	if (typeof CSS === "undefined" || !("highlights" in CSS) || typeof Highlight === "undefined") return;
	for (const name of ALL_REGISTRY_NAMES) CSS.highlights.delete(name);
	if (!root || annotations.length === 0) return;

	const buckets = new Map<string, Range[]>();
	for (const item of annotations) {
		const name = highlightRegistryName(item);
		if (!name || !item.text.trim()) continue;
		const range = findSnippetRange(root, item.text);
		if (!range) continue;
		const list = buckets.get(name) ?? [];
		list.push(range);
		buckets.set(name, list);
	}
	for (const [name, ranges] of buckets) {
		if (ranges.length > 0) CSS.highlights.set(name, new Highlight(...ranges));
	}
}

export function useLiteratureAnnotations(
	paperPath: string,
	containerRef: RefObject<HTMLElement | null>,
	pageOrRange: string,
	contentKey?: string | number,
) {
	const [annotations, setAnnotations] = useState<LiteratureAnnotation[]>(() =>
		readPaperAnnotations(paperPath),
	);

	useEffect(() => {
		setAnnotations(readPaperAnnotations(paperPath));
	}, [paperPath]);

	const pageAnnotations = useMemo(
		() => annotations.filter((item) => item.pageOrRange === pageOrRange),
		[annotations, pageOrRange],
	);

	useEffect(() => {
		void contentKey;
		applyAnnotationHighlights(containerRef.current, pageAnnotations);
		return () => {
			if (typeof CSS !== "undefined" && "highlights" in CSS) {
				for (const name of ALL_REGISTRY_NAMES) CSS.highlights.delete(name);
			}
		};
	}, [containerRef, pageAnnotations, contentKey]);

	const addAnnotation = useCallback(
		(input: {
			kind: "highlight" | "underline" | "text";
			text: string;
			note?: string;
			color: string;
			width?: UnderlineWidth;
			pageOrRange?: string;
		}) => {
			const loc = input.pageOrRange ?? pageOrRange;
			const item: LiteratureAnnotation = {
				id: `ann_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
				path: paperPath,
				pageOrRange: loc,
				kind: input.kind,
				text: input.text.trim(),
				...(input.note?.trim() ? { note: input.note.trim() } : {}),
				color: input.color,
				...(input.kind === "underline" ? { width: input.width ?? 2 } : {}),
				createdAt: Date.now(),
			};
			setAnnotations((prev) => {
				const next = [item, ...prev];
				savePaperAnnotations(paperPath, next);
				return next;
			});
			return item;
		},
		[pageOrRange, paperPath],
	);

	const removeAnnotation = useCallback(
		(id: string) => {
			setAnnotations((prev) => {
				const next = prev.filter((item) => item.id !== id);
				savePaperAnnotations(paperPath, next);
				return next;
			});
		},
		[paperPath],
	);

	return { annotations, pageAnnotations, addAnnotation, removeAnnotation };
}
