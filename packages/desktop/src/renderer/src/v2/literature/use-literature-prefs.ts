import { useCallback, useState } from "react";
import type { LiteratureSideTab } from "./LiteratureSidePane";
import {
	HIGHLIGHT_ON_TRANSLATE_KEY,
	readAutoTranslatePref,
	readBoolPref,
	writeAutoTranslatePref,
	writeBoolPref,
} from "./literature-storage";

export type TrailOrder = "reading" | "page";

/** 文献页界面偏好：划词即译 / 译后高亮（持久化）、右栏页签与目录折叠、足迹排序。 */
export function useLiteraturePrefs() {
	const [autoTranslate, setAutoTranslate] = useState(() => readAutoTranslatePref());
	const [highlightOnTranslate, setHighlightOnTranslate] = useState(() =>
		readBoolPref(HIGHLIGHT_ON_TRANSLATE_KEY, true),
	);
	const [sideTab, setSideTab] = useState<LiteratureSideTab>("notes");
	const [sideOpen, setSideOpen] = useState(true);
	const [dragging, setDragging] = useState(false);
	const [trailOrder, setTrailOrder] = useState<TrailOrder>("reading");

	const toggleAutoTranslate = useCallback(() => {
		setAutoTranslate((prev) => {
			writeAutoTranslatePref(!prev);
			return !prev;
		});
	}, []);
	const toggleHighlightOnTranslate = useCallback(() => {
		setHighlightOnTranslate((prev) => {
			writeBoolPref(HIGHLIGHT_ON_TRANSLATE_KEY, !prev);
			return !prev;
		});
	}, []);

	return {
		autoTranslate,
		toggleAutoTranslate,
		highlightOnTranslate,
		toggleHighlightOnTranslate,
		sideTab,
		setSideTab,
		sideOpen,
		setSideOpen,
		dragging,
		setDragging,
		trailOrder,
		setTrailOrder,
	};
}
