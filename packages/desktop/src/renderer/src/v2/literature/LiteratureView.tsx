import "./literature.css";
import "./literature-popover.css";
import "./literature-upgrade.css";
import { useT } from "../../i18n";
import { InlineBanner } from "../primitives";
import { WorkbenchShell } from "../shell/WorkbenchShell";
import { LiteratureBookshelf } from "./LiteratureBookshelf";
import { LiteratureCanvas, LiteratureEmptyState } from "./LiteratureCanvas";
import { LiteratureSidePane } from "./LiteratureSidePane";
import { LiteratureSideTabs, LiteratureTopbar, openRecentContextMenu } from "./LiteratureTopbar";
import { useLitCopy } from "./literature-copy";
import { type LiteratureViewState, useLiteratureViewState } from "./use-literature-view";

function LiteratureDropBody({ s }: { s: LiteratureViewState }) {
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

function LiteratureSide({ s }: { s: LiteratureViewState }) {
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
					recent={s.recent}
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
					onOpenPaper={s.openPaper}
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
