import { type RefObject, useCallback, useEffect, useMemo, useState } from "react";
import type { ReaderHighlight } from "../knowledge/types";
import {
	type ActiveSelection,
	applyReaderHighlightRanges,
	clearReaderHighlightRegistry,
	findSnippetRange,
	readSelectionIn,
	readStoredHighlights,
	writeStoredHighlights,
} from "../knowledge/use-reader-highlights";
import {
	ALL_ANNOTATION_REGISTRY_NAMES,
	applyAnnotationHighlights,
	type LiteratureAnnotation,
	readPaperAnnotations,
	savePaperAnnotations,
	type UnderlineWidth,
} from "../literature/literature-annotations";

const EMPTY_HIGHLIGHTS: ReaderHighlight[] = [];

export interface AddAnnotationInput {
	kind: "highlight" | "underline" | "text";
	text: string;
	note?: string;
	color: string;
	width?: UnderlineWidth;
	pageOrRange?: string;
}

export interface TextAnnotationsState {
	highlights: ReaderHighlight[];
	selection: ActiveSelection | null;
	clearSelection: () => void;
	addHighlight: (text: string, pageOrRange: string) => void;
	removeHighlight: (id: string) => void;
	annotations: LiteratureAnnotation[];
	pageAnnotations: LiteratureAnnotation[];
	addAnnotation: (input: AddAnnotationInput) => LiteratureAnnotation;
	removeAnnotation: (id: string) => void;
}

function useHighlightStore(docId: string) {
	const [allHighlights, setAllHighlights] = useState<Record<string, ReaderHighlight[]>>(() =>
		readStoredHighlights(),
	);
	const highlights = allHighlights[docId] ?? EMPTY_HIGHLIGHTS;

	const addHighlight = useCallback(
		(text: string, loc: string) => {
			const trimmed = text.trim();
			if (!trimmed) return;
			setAllHighlights((prev) => {
				const existing = prev[docId] ?? [];
				if (existing.some((h) => h.text === trimmed && h.pageOrRange === loc)) return prev;
				const item: ReaderHighlight = {
					id: `hl_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
					docId,
					text: trimmed,
					pageOrRange: loc,
					createdAt: Date.now(),
				};
				const next = { ...prev, [docId]: [item, ...existing] };
				writeStoredHighlights(next);
				return next;
			});
		},
		[docId],
	);

	const removeHighlight = useCallback(
		(id: string) => {
			setAllHighlights((prev) => {
				const next = { ...prev, [docId]: (prev[docId] ?? []).filter((item) => item.id !== id) };
				writeStoredHighlights(next);
				return next;
			});
		},
		[docId],
	);

	return { highlights, addHighlight, removeHighlight };
}

function useAnnotationStore(paperPath: string, pageOrRange: string) {
	const [state, setState] = useState<{ path: string; items: LiteratureAnnotation[] }>(() => ({
		path: paperPath,
		items: readPaperAnnotations(paperPath),
	}));

	useEffect(() => {
		setState((prev) =>
			prev.path === paperPath ? prev : { path: paperPath, items: readPaperAnnotations(paperPath) },
		);
	}, [paperPath]);

	const annotations = useMemo(
		() => (state.path === paperPath ? state.items : readPaperAnnotations(paperPath)),
		[paperPath, state],
	);

	const pageAnnotations = useMemo(
		() => annotations.filter((item) => item.pageOrRange === pageOrRange),
		[annotations, pageOrRange],
	);

	const addAnnotation = useCallback(
		(input: AddAnnotationInput) => {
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
			setState((prev) => {
				const base = prev.path === paperPath ? prev.items : readPaperAnnotations(paperPath);
				const next = [item, ...base];
				savePaperAnnotations(paperPath, next);
				return { path: paperPath, items: next };
			});
			return item;
		},
		[pageOrRange, paperPath],
	);

	const removeAnnotation = useCallback(
		(id: string) => {
			setState((prev) => {
				const base = prev.path === paperPath ? prev.items : readPaperAnnotations(paperPath);
				const next = base.filter((item) => item.id !== id);
				savePaperAnnotations(paperPath, next);
				return { path: paperPath, items: next };
			});
		},
		[paperPath],
	);

	return { annotations, pageAnnotations, addAnnotation, removeAnnotation };
}

function useSelectionTracker(
	docId: string,
	selectionRef: RefObject<HTMLElement | null>,
	pageOrRange: string,
	contentKey?: string | number,
) {
	const [selection, setSelection] = useState<ActiveSelection | null>(null);

	useEffect(() => {
		void docId;
		void pageOrRange;
		setSelection(null);
	}, [docId, pageOrRange]);

	useEffect(() => {
		void contentKey;
		const root = selectionRef.current;
		if (!root) return;
		const onEvent = () => setSelection(readSelectionIn(selectionRef.current, pageOrRange));
		root.addEventListener("mouseup", onEvent);
		root.addEventListener("keyup", onEvent);
		return () => {
			root.removeEventListener("mouseup", onEvent);
			root.removeEventListener("keyup", onEvent);
		};
	}, [contentKey, pageOrRange, selectionRef]);

	const clearSelection = useCallback(() => {
		setSelection(null);
		window.getSelection()?.removeAllRanges();
	}, []);

	return { selection, clearSelection };
}

/**
 * 统一阅读器划词选区 + 高亮 + 文献批注 Hook：
 * 单次挂载同时管理划词选区、通用高亮（`drone-reader-hl`）与文献彩色批注（`drone-lit-*`）。
 */
export function useTextAnnotations(opts: {
	docId: string;
	paperPath: string;
	selectionRef: RefObject<HTMLElement | null>;
	annotationRef?: RefObject<HTMLElement | null>;
	pageOrRange: string;
	contentKey?: string | number;
}): TextAnnotationsState {
	const { docId, paperPath, selectionRef, annotationRef, pageOrRange, contentKey } = opts;
	const targetRef = annotationRef ?? selectionRef;
	const hlStore = useHighlightStore(docId);
	const annStore = useAnnotationStore(paperPath, pageOrRange);
	const selTracker = useSelectionTracker(docId, selectionRef, pageOrRange, contentKey);

	useEffect(() => {
		void contentKey;
		applyReaderHighlightRanges(selectionRef.current, hlStore.highlights);
		applyAnnotationHighlights(targetRef.current, annStore.pageAnnotations, findSnippetRange);
		return () => {
			clearReaderHighlightRegistry();
			if (typeof CSS !== "undefined" && "highlights" in CSS) {
				for (const name of ALL_ANNOTATION_REGISTRY_NAMES) CSS.highlights.delete(name);
			}
		};
	}, [annStore.pageAnnotations, contentKey, hlStore.highlights, selectionRef, targetRef]);

	return { ...hlStore, ...annStore, ...selTracker };
}
