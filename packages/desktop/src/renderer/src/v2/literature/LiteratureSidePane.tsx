import { useT } from "../../i18n";
import type { ReaderHighlight } from "../knowledge/types";
import type { OpenLiteraturePaper } from "./LiteratureCanvas";
import { LiteratureDragonflyPane } from "./LiteratureDragonflyPane";
import type { PinnedTranslationNote } from "./literature-storage";

export type LiteratureSideTab = "notes" | "dragonfly" | "actions";

export interface LiteratureSidePaneProps {
	tab: LiteratureSideTab;
	paper: OpenLiteraturePaper | null;
	currentPage: number;
	numPages: number | null;
	notes: readonly PinnedTranslationNote[];
	highlights: readonly ReaderHighlight[];
	companionSessionId: string | null;
	companionSending: boolean;
	onJumpPage: (page: number) => void;
	onRemoveNote: (id: string) => void;
	onSaveNoteMemory: (note: PinnedTranslationNote) => void;
	onRemoveHighlight: (id: string) => void;
	onSaveHighlightMemory: (item: ReaderHighlight) => void;
	onAskPrompt: (prompt: string) => void;
	onSendFollowUp: (text: string) => void;
	onAbortDragonfly: () => void;
	onOpenCompanionInChat: () => void;
}

function parsePageNum(pageOrRange: string): number | null {
	const m = /^p\.(\d+)$/i.exec(pageOrRange.trim());
	return m ? Number(m[1]) : null;
}

function sortNotesByPage(notes: readonly PinnedTranslationNote[]): PinnedTranslationNote[] {
	return notes.toSorted((a, b) => {
		const pa = parsePageNum(a.pageOrRange) ?? Number.MAX_SAFE_INTEGER;
		const pb = parsePageNum(b.pageOrRange) ?? Number.MAX_SAFE_INTEGER;
		return pa !== pb ? pa - pb : b.createdAt - a.createdAt;
	});
}

function ActionsSideTab({
	paper,
	currentPage,
	numPages,
	onAskPrompt,
}: Pick<LiteratureSidePaneProps, "paper" | "currentPage" | "numPages" | "onAskPrompt">) {
	const t = useT();
	const actions = [
		t("literature.side.actionDesign"),
		t("literature.side.actionMethods"),
		t("literature.side.actionCritique"),
	];
	return (
		<div className="v2-lit-side" data-testid="lit-side-actions">
			{!paper ? (
				<p className="v2-lit-side-empty">{t("literature.side.noDocHint")}</p>
			) : (
				<>
					<dl className="v2-lit-meta-list">
						<div className="v2-lit-meta-row">
							<dt>{t("literature.side.metaPath")}</dt>
							<dd title={paper.path}>{paper.path}</dd>
						</div>
						{numPages !== null && (
							<div className="v2-lit-meta-row">
								<dt>{t("literature.side.metaPages")}</dt>
								<dd className="v2-lit-mono">{numPages}</dd>
							</div>
						)}
						<div className="v2-lit-meta-row">
							<dt>{t("literature.side.metaCurrent")}</dt>
							<dd className="v2-lit-mono">{paper.ext === "PDF" ? `p.${currentPage}` : "MD"}</dd>
						</div>
					</dl>
					<div className="v2-lit-side-group">
						<h3 className="v2-lit-side-heading">{t("literature.side.actionsHeading")}</h3>
						<div className="v2-lit-action-list">
							{actions.map((prompt) => (
								<button
									key={prompt}
									type="button"
									className="v2-lit-action-btn"
									onClick={() => onAskPrompt(prompt)}
								>
									{prompt}
								</button>
							))}
						</div>
					</div>
				</>
			)}
		</div>
	);
}

function PinnedNoteCard({
	note,
	onJumpPage,
	onRemoveNote,
	onSaveNoteMemory,
}: {
	note: PinnedTranslationNote;
	onJumpPage: (page: number) => void;
	onRemoveNote: (id: string) => void;
	onSaveNoteMemory: (note: PinnedTranslationNote) => void;
}) {
	const t = useT();
	const pageNum = parsePageNum(note.pageOrRange);
	return (
		<article className="v2-lit-note-card" data-testid="lit-pinned-note">
			<div className="v2-lit-note-head">
				{pageNum !== null ? (
					<button
						type="button"
						className="v2-lit-note-page"
						title={t("literature.side.jumpPage", { page: note.pageOrRange })}
						onClick={() => onJumpPage(pageNum)}
					>
						{note.pageOrRange}
					</button>
				) : (
					<span className="v2-lit-note-page">{note.pageOrRange}</span>
				)}
				<span className="v2-lit-note-model">{note.modelUsed.split("/").pop() ?? note.modelUsed}</span>
				<button
					type="button"
					className="v2-lit-note-del"
					aria-label={t("literature.side.removeNote")}
					onClick={() => onRemoveNote(note.id)}
				>
					×
				</button>
			</div>
			<blockquote className="v2-lit-note-src">{note.sourceText}</blockquote>
			<p className="v2-lit-note-tr">{note.translation}</p>
			{note.terms.length > 0 && (
				<div className="v2-lit-note-terms">
					{note.terms.map((item) => (
						<span key={`${item.term}:${item.meaning}`} className="v2-lit-term-chip is-compact">
							<strong>{item.term}</strong>
							<span>{item.meaning}</span>
						</span>
					))}
				</div>
			)}
			<div className="v2-lit-note-foot">
				<button type="button" className="v2-lit-link-btn" onClick={() => onSaveNoteMemory(note)}>
					{t("literature.popover.saveMemory")}
				</button>
			</div>
		</article>
	);
}

function HighlightsSection({
	highlights,
	onJumpPage,
	onRemoveHighlight,
	onSaveHighlightMemory,
}: Pick<
	LiteratureSidePaneProps,
	"highlights" | "onJumpPage" | "onRemoveHighlight" | "onSaveHighlightMemory"
>) {
	const t = useT();
	return (
		<section className="v2-lit-side-group" aria-label={t("literature.side.highlightsHeading")}>
			<h3 className="v2-lit-side-heading">
				{t("literature.side.highlightsHeading")}
				{highlights.length > 0 && <span className="v2-lit-count">{highlights.length}</span>}
			</h3>
			{highlights.length === 0 ? (
				<p className="v2-lit-side-empty">{t("literature.side.highlightsEmpty")}</p>
			) : (
				<div className="v2-lit-hl-list">
					{highlights.map((item) => {
						const pageNum = parsePageNum(item.pageOrRange);
						return (
							<div key={item.id} className="v2-lit-hl-row">
								<mark className="v2-lit-hl-text">{item.text}</mark>
								<div className="v2-lit-hl-meta">
									{pageNum !== null ? (
										<button type="button" className="v2-lit-note-page" onClick={() => onJumpPage(pageNum)}>
											{item.pageOrRange}
										</button>
									) : (
										<span className="v2-lit-note-page">{item.pageOrRange}</span>
									)}
									<button
										type="button"
										className="v2-lit-link-btn"
										onClick={() => onSaveHighlightMemory(item)}
									>
										{t("memoryPage.v2.reader.saveAsMemory")}
									</button>
									<button
										type="button"
										className="v2-lit-note-del"
										aria-label={t("memoryPage.v2.reader.removeHighlight")}
										onClick={() => onRemoveHighlight(item.id)}
									>
										×
									</button>
								</div>
							</div>
						);
					})}
				</div>
			)}
		</section>
	);
}

export function LiteratureSidePane(props: LiteratureSidePaneProps) {
	const t = useT();
	if (props.tab === "dragonfly") {
		return (
			<LiteratureDragonflyPane
				key={props.paper?.path ?? "none"}
				paper={props.paper}
				sessionId={props.companionSessionId}
				sending={props.companionSending}
				onSendFollowUp={props.onSendFollowUp}
				onAbort={props.onAbortDragonfly}
				onOpenInChat={props.onOpenCompanionInChat}
				onQuickAsk={props.onAskPrompt}
			/>
		);
	}
	if (props.tab === "actions") return <ActionsSideTab {...props} />;
	const orderedNotes = sortNotesByPage(props.notes);
	return (
		<div className="v2-lit-side" data-testid="lit-side-notes">
			<section className="v2-lit-side-group" aria-label={t("literature.side.notesHeading")}>
				<h3 className="v2-lit-side-heading">
					{t("literature.side.notesHeading")}
					{orderedNotes.length > 0 && <span className="v2-lit-count">{orderedNotes.length}</span>}
				</h3>
				{orderedNotes.length === 0 ? (
					<p className="v2-lit-side-empty">{t("literature.side.notesEmpty")}</p>
				) : (
					<div className="v2-lit-note-list">
						{orderedNotes.map((note) => (
							<PinnedNoteCard
								key={note.id}
								note={note}
								onJumpPage={props.onJumpPage}
								onRemoveNote={props.onRemoveNote}
								onSaveNoteMemory={props.onSaveNoteMemory}
							/>
						))}
					</div>
				)}
			</section>
			<HighlightsSection
				highlights={props.highlights}
				onJumpPage={props.onJumpPage}
				onRemoveHighlight={props.onRemoveHighlight}
				onSaveHighlightMemory={props.onSaveHighlightMemory}
			/>
		</div>
	);
}
