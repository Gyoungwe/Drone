import { useCallback, useState } from "react";
import { readStorageString, writeStorageString } from "../../lib/storage";
import type { LiteratureSideTab } from "./LiteratureSidePane";
import { type AnnotationToolState, DEFAULT_ANNOTATION_TOOL } from "./literature-annotations";
import { HIGHLIGHT_ON_TRANSLATE_KEY, readBoolPref, writeBoolPref } from "./literature-storage";

export type TrailOrder = "reading" | "page";
export type TranslationPlacement = "inline" | "sidebar";

const SELECTION_TRANSLATE_KEY = "drone.v2.lit.selectionTranslate";
const TRANSLATION_PLACEMENT_KEY = "drone.v2.lit.translationPlacement";

function readPlacementPref(): TranslationPlacement {
	return readStorageString(TRANSLATION_PLACEMENT_KEY) === "inline" ? "inline" : "sidebar";
}

function writePlacementPref(next: TranslationPlacement): void {
	writeStorageString(TRANSLATION_PLACEMENT_KEY, next);
}

/** 文献页界面偏好：标记工具、划词翻译开关与位置、全文 1:1 对照模式、右栏页签与目录联动。 */
export function useLiteraturePrefs() {
	const [selectionTranslateEnabled, setSelectionTranslateEnabled] = useState(() =>
		readBoolPref(SELECTION_TRANSLATE_KEY, true),
	);
	const [translationPlacement, setTranslationPlacementState] = useState<TranslationPlacement>(() =>
		readPlacementPref(),
	);
	const [highlightOnTranslate, setHighlightOnTranslate] = useState(() =>
		readBoolPref(HIGHLIGHT_ON_TRANSLATE_KEY, true),
	);
	const [parallelMode, setParallelMode] = useState(false);
	const [annotationTool, setAnnotationTool] = useState<AnnotationToolState>(DEFAULT_ANNOTATION_TOOL);
	const [sideTab, setSideTab] = useState<LiteratureSideTab>("notes");
	const [sideOpen, setSideOpen] = useState(true);
	const [outlineExpandNonce, setOutlineExpandNonce] = useState(0);
	const [dragging, setDragging] = useState(false);
	const [trailOrder, setTrailOrder] = useState<TrailOrder>("reading");

	const toggleSelectionTranslate = useCallback(() => {
		setSelectionTranslateEnabled((prev) => {
			const next = !prev;
			writeBoolPref(SELECTION_TRANSLATE_KEY, next);
			return next;
		});
	}, []);

	const setTranslationPlacement = useCallback((next: TranslationPlacement) => {
		writePlacementPref(next);
		setTranslationPlacementState(next);
	}, []);

	const toggleHighlightOnTranslate = useCallback(() => {
		setHighlightOnTranslate((prev) => {
			writeBoolPref(HIGHLIGHT_ON_TRANSLATE_KEY, !prev);
			return !prev;
		});
	}, []);

	const toggleParallelMode = useCallback(() => {
		setParallelMode((prev) => {
			const next = !prev;
			if (next) {
				setSideOpen(true);
				setOutlineExpandNonce((n) => n + 1);
			}
			return next;
		});
	}, []);

	return {
		selectionTranslateEnabled,
		toggleSelectionTranslate,
		translationPlacement,
		setTranslationPlacement,
		highlightOnTranslate,
		toggleHighlightOnTranslate,
		parallelMode,
		setParallelMode,
		toggleParallelMode,
		annotationTool,
		setAnnotationTool,
		sideTab,
		setSideTab,
		sideOpen,
		setSideOpen,
		outlineExpandNonce,
		dragging,
		setDragging,
		trailOrder,
		setTrailOrder,
	};
}
