import "./literature.css";
import "./literature-popover.css";
import "./literature-upgrade.css";
import { type DragEvent, useCallback, useMemo, useRef, useState } from "react";
import { useT } from "../../i18n";
import { useSessionsStore } from "../../stores/sessions";
import type { ReaderHighlight } from "../knowledge/types";
import { InlineBanner } from "../primitives";
import { WorkbenchShell } from "../shell/WorkbenchShell";
import { type BookshelfItem, LiteratureBookshelf, useBookshelfItems } from "./LiteratureBookshelf";
import { LiteratureCanvas, LiteratureEmptyState, type OpenLiteraturePaper } from "./LiteratureCanvas";
import { LiteratureSidePane } from "./LiteratureSidePane";
import { LiteratureSideTabs, LiteratureTopbar, openRecentContextMenu } from "./LiteratureTopbar";
import { useLitCopy } from "./literature-copy";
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

function useLiteratureViewState() {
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

type ViewState = ReturnType<typeof useLiteratureViewState>;

function LiteratureDropBody({ s }: { s: ViewState }) {
	const t = useT();
	return (
		/* biome-ignore lint/a11y/noStaticElementInteractions: dropzone wraps reader canvas */
		<div
			className={`v2-lit-canvas${s.prefs.dragging ? " is-dragging" : ""}`}
			onDragOver={(e) => {
				e.preventDefault();
				if (!s.prefs.dragging) s.prefs.setDragging(true);
			}}
			onDragLeave={() => s.prefs.setDragging(false)}
			onDrop={s.handleDrop}
		>
			{s.prefs.dragging && (
				<InlineBanner tone="info" className="v2-lit-drop-banner">
					{t("literature.empty.dropActive")}
				</InlineBanner>
			)}
			{s.mode === "shelf" ? (
				<LiteratureBookshelf
					items={s.shelfItems}
					activePaperPath={s.paper?.path ?? null}
					onOpenPaper={s.handleOpenShelfItem}
					onPickFile={s.pickLocalFile}
					onTogglePin={s.handleTogglePin}
					onRemovePaper={s.handleRemoveRecent}
				/>
			) : s.paper ? (
				<LiteratureCanvas
					key={s.paper.path}
					paper={s.paper}
					selectionTranslateEnabled={s.prefs.selectionTranslateEnabled}
					translationPlacement={s.prefs.translationPlacement}
					highlightOnTranslate={s.prefs.highlightOnTranslate}
					parallelMode={s.prefs.parallelMode}
					annotationTool={s.prefs.annotationTool}
					jumpTarget={s.jump.target}
					onPageMeta={s.handlePageMeta}
					onHighlightsSync={s.handleHighlightsSync}
					onSections={s.setSections}
					onTranslate={s.trail.translate}
					onSaveMemory={s.handleSaveMemory}
					onAskDragonfly={(sel) => s.handleAskDragonfly(undefined, sel)}
				/>
			) : (
				<LiteratureEmptyState
					recent={s.recent}
					onPickFile={s.pickLocalFile}
					onOpenRecent={(item) =>
						s.openPaper({ path: item.path, title: item.title, page: item.lastPage, cwd: item.cwd })
					}
				/>
			)}
		</div>
	);
}

function LiteratureSide({ s }: { s: ViewState }) {
	const showTranslationNotes = s.prefs.selectionTranslateEnabled && !s.prefs.parallelMode;
	return (
		<LiteratureSidePane
			tab={s.prefs.sideTab}
			paper={s.paper}
			currentPage={s.page.current}
			numPages={s.page.total}
			notes={s.trail.notes}
			anchors={s.trail.anchors}
			trail={s.trailEntries}
			sections={s.sections}
			highlights={s.highlights}
			trailOrder={s.prefs.trailOrder}
			focus={s.trail.focus}
			companionSessionId={s.companionSessionId}
			companionSending={s.companionSending}
			showTranslationNotes={showTranslationNotes}
			outlineExpandNonce={s.prefs.outlineExpandNonce}
			onTrailOrder={s.prefs.setTrailOrder}
			onFocusEntry={s.focusEntry}
			onJumpSource={s.jump.jumpToSource}
			onJumpSection={(section) => s.jump.jumpTo(section.page, section.title)}
			onJumpPage={(page) => s.jump.jumpTo(page, "")}
			onRetryNote={s.trail.retryNote}
			onRemoveNote={s.trail.removeNote}
			onSaveNoteMemory={(note) => s.handleSaveMemory(note.sourceText, note.pageOrRange, note.translation)}
			onRemoveHighlight={(id) => s.removeHighlightRef.current(id)}
			onSaveHighlightMemory={(item) => s.handleSaveMemory(item.text, item.pageOrRange)}
			onAskPrompt={(prompt) => s.handleAskDragonfly(prompt)}
			onSendFollowUp={s.handleSendFollowUp}
			onAbortDragonfly={s.handleAbortDragonfly}
			onOpenCompanionInChat={s.handleOpenCompanionInChat}
		/>
	);
}

export function LiteratureView() {
	const t = useT();
	const copy = useLitCopy();
	const s = useLiteratureViewState();
	const isReader = s.mode === "reader";
	return (
		<WorkbenchShell
			testId="v2-literature"
			className="v2-lit-shell"
			header={
				<LiteratureTopbar
					mode={s.mode}
					shelfCount={s.shelfItems.length}
					paper={s.paper}
					annotationTool={s.prefs.annotationTool}
					onAnnotationToolChange={s.prefs.setAnnotationTool}
					highlightOnTranslate={s.prefs.highlightOnTranslate}
					onToggleHighlight={s.prefs.toggleHighlightOnTranslate}
					selectionTranslateEnabled={s.prefs.selectionTranslateEnabled}
					onToggleSelectionTranslate={s.prefs.toggleSelectionTranslate}
					translationPlacement={s.prefs.translationPlacement}
					onTranslationPlacementChange={s.prefs.setTranslationPlacement}
					parallelMode={s.prefs.parallelMode}
					onToggleParallelMode={s.prefs.toggleParallelMode}
					onBackToShelf={() => s.setMode("shelf")}
					onContinueReading={() => {
						if (s.paper) s.setMode("reader");
					}}
					onPickFile={s.pickLocalFile}
					onOpenRecent={(e) =>
						openRecentContextMenu(e, s.recent, s.paper?.path, t("literature.recentEmpty"), s.openPaper)
					}
					onAskBot={() => s.handleAskDragonfly(copy.paper2agent.prompt)}
				/>
			}
			sideHeader={
				isReader ? <LiteratureSideTabs tab={s.prefs.sideTab} onChange={s.prefs.setSideTab} /> : undefined
			}
			sideLabel={t("literature.side.label")}
			sideOpen={isReader ? s.prefs.sideOpen : false}
			onSideOpenChange={s.prefs.setSideOpen}
			side={isReader ? <LiteratureSide s={s} /> : undefined}
		>
			<LiteratureDropBody s={s} />
		</WorkbenchShell>
	);
}
