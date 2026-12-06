import { type DragEvent, useCallback, useMemo, useRef, useState } from "react";
import { useSessionsStore } from "../../stores/sessions";
import type { ReaderHighlight } from "../knowledge/types";
import { type BookshelfItem, useBookshelfItems } from "./LiteratureBookshelf";
import type { OpenLiteraturePaper } from "./LiteratureCanvas";
import type { PaperSection } from "./literature-sections";
import {
	type RecentPaper,
	readRecentPapers,
	removeRecentPaper,
	togglePinRecentPaper,
	updateRecentPaperProgress,
} from "./literature-storage";
import { type PassageJumpTarget, parsePageNum } from "./passage-jump";
import {
	resolveScopedPaperCwd,
	useLiteratureDispatchActions,
	usePaperLoader,
} from "./use-literature-actions";
import { useLiteraturePrefs } from "./use-literature-prefs";
import { buildReadingTrail, type TrailEntry, useReadingTrail } from "./use-reading-trail";

function extractDroppedFilePath(file: File): string | null {
	const withPath = file as File & { path?: unknown };
	return typeof withPath.path === "string" && withPath.path.trim() ? withPath.path.trim() : null;
}

function initialPaper(): OpenLiteraturePaper | null {
	const first = readRecentPapers()[0];
	return first
		? {
				path: first.path,
				title: first.title,
				ext: first.ext,
				cwd: resolveScopedPaperCwd(first.path, first.cwd),
				initialPage: first.lastPage,
			}
		: null;
}

function useJumpTarget(paperPath: string | null) {
	const [jump, setJump] = useState<(PassageJumpTarget & { path: string }) | null>(null);
	const jumpTo = useCallback(
		(page: number | null, text: string) => {
			if (!paperPath) return;
			setJump((prev) => ({ path: paperPath, page, text, nonce: (prev?.nonce ?? 0) + 1 }));
		},
		[paperPath],
	);
	const jumpToSource = useCallback(
		(pageOrRange: string, text: string) => jumpTo(parsePageNum(pageOrRange), text),
		[jumpTo],
	);
	const target = jump && jump.path === paperPath ? jump : null;
	return { target, jumpTo, jumpToSource };
}

function useCompanionBinding(paperPath: string | null) {
	const [companionByPaper, setCompanionByPaper] = useState<Record<string, string>>({});
	const bindCompanionSession = useCallback((path: string, sessionId: string) => {
		setCompanionByPaper((prev) => ({ ...prev, [path]: sessionId }));
	}, []);
	const rawCompanionId = paperPath ? (companionByPaper[paperPath] ?? null) : null;
	const companionSessionId = useSessionsStore((state) =>
		rawCompanionId && state.sessions.some((s) => s.sessionId === rawCompanionId) ? rawCompanionId : null,
	);
	return { companionSessionId, bindCompanionSession };
}

/** 画布回传的页码、高亮与章节。 */
function useCanvasSync() {
	const [currentPage, setCurrentPage] = useState(1);
	const [numPages, setNumPages] = useState<number | null>(null);
	const [sections, setSections] = useState<readonly PaperSection[]>([]);
	const [highlights, setHighlights] = useState<readonly ReaderHighlight[]>([]);
	const removeHighlightRef = useRef<(id: string) => void>(() => undefined);
	const handlePageMeta = useCallback((page: number, total: number | null) => {
		setCurrentPage(page);
		setNumPages(total);
	}, []);
	const handleHighlightsSync = useCallback(
		(items: readonly ReaderHighlight[], removeFn: (id: string) => void) => {
			setHighlights(items);
			removeHighlightRef.current = removeFn;
		},
		[],
	);
	return {
		currentPage,
		setCurrentPage,
		numPages,
		setNumPages,
		sections,
		setSections,
		highlights,
		setHighlights,
		removeHighlightRef,
		handlePageMeta,
		handleHighlightsSync,
	};
}

function useEntryFocus(prefs: ReturnType<typeof useLiteraturePrefs>, focusTrailId: (id: string) => void) {
	const { setSideTab, setSideOpen } = prefs;
	return useCallback(
		(entry: TrailEntry) => {
			setSideOpen(true);
			setSideTab(entry.kind === "note" ? "notes" : "dragonfly");
			focusTrailId(entry.id);
		},
		[focusTrailId, setSideOpen, setSideTab],
	);
}

function useShelfNavigation(sync: ReturnType<typeof useCanvasSync>) {
	const cwd = useSessionsStore((state) => state.cwd) || null;
	const [mode, setMode] = useState<"shelf" | "reader">("shelf");
	const [recent, setRecent] = useState<RecentPaper[]>(() => readRecentPapers());
	const [paper, setPaper] = useState<OpenLiteraturePaper | null>(initialPaper);
	const shelfItems = useBookshelfItems(recent, cwd);
	const setPaperAndRead = useCallback((next: OpenLiteraturePaper) => {
		setPaper(next);
		setMode("reader");
	}, []);
	const openPaper = usePaperLoader(
		setPaperAndRead,
		sync.setCurrentPage,
		sync.setNumPages,
		sync.setHighlights,
		setRecent,
	);
	const handlePageMeta = useCallback(
		(page: number, total: number | null) => {
			sync.handlePageMeta(page, total);
			if (paper?.ext === "PDF" && total !== null) {
				setRecent(updateRecentPaperProgress(paper.path, page, total));
			}
		},
		[paper?.ext, paper?.path, sync.handlePageMeta],
	);
	const handleRemoveRecent = useCallback((path: string) => {
		setRecent(removeRecentPaper(path));
		setPaper((prev) => (prev?.path === path ? null : prev));
	}, []);
	const handleTogglePin = useCallback((path: string) => setRecent(togglePinRecentPaper(path)), []);
	const handleOpenShelfItem = useCallback(
		(item: BookshelfItem) =>
			openPaper({ path: item.path, title: item.title, page: item.lastPage, cwd: item.cwd }),
		[openPaper],
	);
	return {
		mode,
		setMode,
		recent,
		shelfItems,
		paper,
		openPaper,
		handlePageMeta,
		handleRemoveRecent,
		handleTogglePin,
		handleOpenShelfItem,
	};
}

export function useLiteratureViewState() {
	const sync = useCanvasSync();
	const shelf = useShelfNavigation(sync);
	const prefs = useLiteraturePrefs();
	const { companionSessionId, bindCompanionSession } = useCompanionBinding(shelf.paper?.path ?? null);
	const trail = useReadingTrail({
		paper: shelf.paper,
		setSideTab: prefs.setSideTab,
		setSideOpen: prefs.setSideOpen,
	});
	const trailEntries = useMemo(
		() => buildReadingTrail(trail.notes, trail.anchors),
		[trail.notes, trail.anchors],
	);
	const jump = useJumpTarget(shelf.paper?.path ?? null);
	const dispatch = useLiteratureDispatchActions({
		paper: shelf.paper,
		currentPage: sync.currentPage,
		openPaper: shelf.openPaper,
		companionSessionId,
		bindCompanionSession,
		setSideTab: prefs.setSideTab,
		setSideOpen: prefs.setSideOpen,
		onAnchor: trail.recordAnchor,
	});
	const focusEntry = useEntryFocus(prefs, trail.focusEntry);
	const handleDrop = (event: DragEvent<HTMLDivElement>) => {
		event.preventDefault();
		prefs.setDragging(false);
		const file = event.dataTransfer.files?.[0];
		const droppedPath = file ? extractDroppedFilePath(file) : null;
		if (droppedPath && file) shelf.openPaper({ path: droppedPath, title: file.name });
	};
	return {
		...shelf,
		companionSessionId,
		page: { current: sync.currentPage, total: sync.numPages },
		sections: sync.sections,
		setSections: sync.setSections,
		prefs,
		trail,
		trailEntries,
		jump,
		focusEntry,
		highlights: sync.highlights,
		removeHighlightRef: sync.removeHighlightRef,
		handleHighlightsSync: sync.handleHighlightsSync,
		handleDrop,
		...dispatch,
	};
}

export type LiteratureViewState = ReturnType<typeof useLiteratureViewState>;
