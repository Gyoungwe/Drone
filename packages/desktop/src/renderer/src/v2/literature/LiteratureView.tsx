import "./literature.css";
import "./literature-popover.css";
import { type DragEvent, type MouseEvent, useCallback, useRef, useState } from "react";
import { type ContextMenuGroups, useContextMenuStore } from "../../components/ui/ContextMenu";
import { useT } from "../../i18n";
import { useSessionsStore } from "../../stores/sessions";
import type { ReaderHighlight } from "../knowledge/types";
import { WorkbenchShell } from "../shell/WorkbenchShell";
import { LiteratureCanvas, LiteratureEmptyState, type OpenLiteraturePaper } from "./LiteratureCanvas";
import { LiteratureSidePane, type LiteratureSideTab } from "./LiteratureSidePane";
import {
	type PinnedTranslationNote,
	type RecentPaper,
	readAutoTranslatePref,
	readPinnedNotes,
	readRecentPapers,
	writeAutoTranslatePref,
} from "./literature-storage";
import { TranslationModelChip } from "./TranslationModelChip";
import {
	useLiteratureDispatchActions,
	useLiteratureNoteActions,
	usePaperLoader,
} from "./use-literature-actions";

function extractDroppedFilePath(file: File): string | null {
	const withPath = file as File & { path?: unknown };
	return typeof withPath.path === "string" && withPath.path.trim() ? withPath.path.trim() : null;
}

function openRecentContextMenu(
	event: MouseEvent<HTMLButtonElement>,
	recent: readonly RecentPaper[],
	activePath: string | undefined,
	emptyLabel: string,
	onOpen: (target: { path: string; title?: string; page?: number; cwd?: string }) => void,
) {
	const rect = event.currentTarget.getBoundingClientRect();
	const groups: ContextMenuGroups =
		recent.length === 0
			? [[{ id: "recent-empty", label: emptyLabel, disabled: true, onSelect: () => undefined }]]
			: [
					recent.map((item) => ({
						id: `recent-${item.path}`,
						label: item.title,
						hint: item.ext,
						checked: activePath === item.path,
						onSelect: () =>
							onOpen({ path: item.path, title: item.title, page: item.lastPage, cwd: item.cwd }),
					})),
				];
	useContextMenuStore.getState().open(rect.left, rect.bottom + 6, groups);
}

function LiteratureTopbar(props: {
	paper: OpenLiteraturePaper | null;
	autoTranslate: boolean;
	onPickFile: () => void;
	onOpenRecent: (event: MouseEvent<HTMLButtonElement>) => void;
	onToggleAuto: () => void;
	onAskBot: () => void;
}) {
	const t = useT();
	const { paper, autoTranslate, onPickFile, onOpenRecent, onToggleAuto, onAskBot } = props;
	return (
		<div className="v2-lit-topbar" role="toolbar" aria-label={t("literature.title")}>
			<div className="v2-lit-topbar-group">
				<button
					type="button"
					className="v2-cap-btn is-small"
					data-testid="lit-open-file"
					onClick={onPickFile}
				>
					{t("literature.openFile")}
				</button>
				<button
					type="button"
					className="v2-cap-btn is-small"
					data-testid="lit-recent-btn"
					onClick={onOpenRecent}
				>
					{t("literature.recentLabel")} ▾
				</button>
				{paper && (
					<span className="v2-lit-doc-title" title={paper.path}>
						{paper.title}
					</span>
				)}
			</div>
			<div className="v2-lit-topbar-group">
				<button
					type="button"
					className="v2-cap-btn is-small"
					aria-pressed={autoTranslate}
					title={t("literature.autoTranslateHint")}
					data-testid="lit-auto-translate-toggle"
					onClick={onToggleAuto}
				>
					{t("literature.autoTranslate")}
				</button>
				<TranslationModelChip />
				<button
					type="button"
					className="v2-cap-btn is-primary is-small"
					disabled={!paper}
					title={t("literature.askDragonflyHint")}
					data-testid="lit-ask-dragonfly-btn"
					onClick={onAskBot}
				>
					{t("literature.askDragonflyBot")}
				</button>
			</div>
		</div>
	);
}

function LiteratureSideTabs({
	tab,
	onChange,
}: {
	tab: LiteratureSideTab;
	onChange: (t: LiteratureSideTab) => void;
}) {
	const t = useT();
	return (
		<div className="v2-lit-side-tabs" role="tablist" aria-label={t("literature.side.label")}>
			<button
				type="button"
				role="tab"
				aria-selected={tab === "notes"}
				className={`v2-lit-side-tab${tab === "notes" ? " is-active" : ""}`}
				onClick={() => onChange("notes")}
			>
				{t("literature.side.tabNotes")}
			</button>
			<button
				type="button"
				role="tab"
				aria-selected={tab === "actions"}
				className={`v2-lit-side-tab${tab === "actions" ? " is-active" : ""}`}
				onClick={() => onChange("actions")}
			>
				{t("literature.side.tabActions")}
			</button>
		</div>
	);
}

function initialPaper(): OpenLiteraturePaper | null {
	const first = readRecentPapers()[0];
	return first
		? { path: first.path, title: first.title, ext: first.ext, cwd: first.cwd, initialPage: first.lastPage }
		: null;
}

function useLiteratureViewState() {
	const cwd = useSessionsStore((s) => s.cwd);
	const [recent, setRecent] = useState<RecentPaper[]>(() => readRecentPapers());
	const [paper, setPaper] = useState<OpenLiteraturePaper | null>(initialPaper);
	const [currentPage, setCurrentPage] = useState(1);
	const [numPages, setNumPages] = useState<number | null>(null);
	const [jumpPageNonce, setJumpPageNonce] = useState<{ page: number; nonce: number } | null>(null);
	const [autoTranslate, setAutoTranslate] = useState(() => readAutoTranslatePref());
	const [sideTab, setSideTab] = useState<LiteratureSideTab>("notes");
	const [notes, setNotes] = useState<PinnedTranslationNote[]>(() =>
		paper ? readPinnedNotes(paper.path) : [],
	);
	const [highlights, setHighlights] = useState<readonly ReaderHighlight[]>([]);
	const [dragging, setDragging] = useState(false);
	const removeHighlightRef = useRef<(id: string) => void>(() => undefined);
	const openPaper = usePaperLoader(
		cwd,
		setPaper,
		setCurrentPage,
		setNumPages,
		setNotes,
		setHighlights,
		setRecent,
	);
	const noteActions = useLiteratureNoteActions(paper, setNotes, setSideTab);
	const dispatch = useLiteratureDispatchActions(cwd, paper, currentPage, openPaper);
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
	const handleDrop = (event: DragEvent<HTMLDivElement>) => {
		event.preventDefault();
		setDragging(false);
		const file = event.dataTransfer.files?.[0];
		const droppedPath = file ? extractDroppedFilePath(file) : null;
		if (droppedPath && file) openPaper({ path: droppedPath, title: file.name, cwd: cwd ?? undefined });
	};
	return {
		recent,
		paper,
		page: { current: currentPage, total: numPages, jump: jumpPageNonce, setJump: setJumpPageNonce },
		prefs: { autoTranslate, setAutoTranslate, sideTab, setSideTab, dragging, setDragging },
		notes,
		highlights,
		removeHighlightRef,
		openPaper,
		handlePageMeta,
		handleHighlightsSync,
		handleDrop,
		...noteActions,
		...dispatch,
	};
}

function LiteratureDropBody({ s }: { s: ReturnType<typeof useLiteratureViewState> }) {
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
				<div className="v2-lit-drop-banner" role="status">
					{t("literature.empty.dropActive")}
				</div>
			)}
			{s.paper ? (
				<LiteratureCanvas
					key={s.paper.path}
					paper={s.paper}
					autoTranslate={s.prefs.autoTranslate}
					jumpPageNonce={s.page.jump}
					onPageMeta={s.handlePageMeta}
					onHighlightsSync={s.handleHighlightsSync}
					onPinNote={s.handlePinNote}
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

export function LiteratureView() {
	const t = useT();
	const s = useLiteratureViewState();
	return (
		<WorkbenchShell
			testId="v2-literature"
			className="v2-lit-shell"
			header={
				<LiteratureTopbar
					paper={s.paper}
					autoTranslate={s.prefs.autoTranslate}
					onPickFile={s.pickLocalFile}
					onOpenRecent={(e) =>
						openRecentContextMenu(e, s.recent, s.paper?.path, t("literature.recentEmpty"), s.openPaper)
					}
					onToggleAuto={() =>
						s.prefs.setAutoTranslate((prev) => {
							writeAutoTranslatePref(!prev);
							return !prev;
						})
					}
					onAskBot={() => s.handleAskDragonfly()}
				/>
			}
			sideHeader={<LiteratureSideTabs tab={s.prefs.sideTab} onChange={s.prefs.setSideTab} />}
			sideLabel={t("literature.side.label")}
			defaultSideOpen
			side={
				<LiteratureSidePane
					tab={s.prefs.sideTab}
					paper={s.paper}
					currentPage={s.page.current}
					numPages={s.page.total}
					notes={s.notes}
					highlights={s.highlights}
					onJumpPage={(page) => s.page.setJump((prev) => ({ page, nonce: (prev?.nonce ?? 0) + 1 }))}
					onRemoveNote={s.handleRemoveNote}
					onSaveNoteMemory={(note) => s.handleSaveMemory(note.sourceText, note.pageOrRange, note.translation)}
					onRemoveHighlight={(id) => s.removeHighlightRef.current(id)}
					onSaveHighlightMemory={(item) => s.handleSaveMemory(item.text, item.pageOrRange)}
					onAskPrompt={(prompt) => s.handleAskDragonfly(prompt)}
				/>
			}
		>
			<LiteratureDropBody s={s} />
		</WorkbenchShell>
	);
}
