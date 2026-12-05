import { useT } from "../../i18n";
import type { ReaderHighlight } from "../knowledge/types";
import { StreamBar } from "../settings/parts";
import { JumpSourceButton } from "./LiteratureOutlineBox";
import type { PinnedTranslationNote } from "./literature-storage";

export interface TrailNoteActions {
	onJumpSource: (pageOrRange: string, text: string) => void;
	onRetryNote: (id: string) => void;
	onRemoveNote: (id: string) => void;
	onSaveNoteMemory: (note: PinnedTranslationNote) => void;
}

function NoteBody({
	note,
	onRetry,
	onRemove,
}: {
	note: PinnedTranslationNote;
	onRetry: () => void;
	onRemove: () => void;
}) {
	const t = useT();
	if (note.status === "pending") {
		return (
			<p className="v2-lit-note-status" role="status">
				{t(note.mode === "explain" ? "literature.popover.loadingExplain" : "literature.popover.loading")}
			</p>
		);
	}
	if (note.status === "error") {
		return (
			<div className="v2-lit-note-error" role="alert">
				<p>{note.error}</p>
				<div className="v2-lit-note-foot">
					<button
						type="button"
						className="v2-cap-btn is-small"
						data-testid="lit-note-retry"
						onClick={onRetry}
					>
						{t("literature.popover.retry")}
					</button>
					<button type="button" className="v2-cap-btn is-small" onClick={onRemove}>
						{t("literature.trail.delete")}
					</button>
				</div>
			</div>
		);
	}
	return (
		<>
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
		</>
	);
}

/** 阅读足迹卡片：翻译中流式状态条 → 原地填入译文与术语；失败可重试 / 删除。 */
export function TrailNoteCard({
	note,
	seq,
	actions,
}: {
	note: PinnedTranslationNote;
	seq: number;
	actions: TrailNoteActions;
}) {
	const t = useT();
	const tag = note.mode === "explain" ? t("literature.trail.tagExplain") : t("literature.trail.tagTranslate");
	return (
		<article
			className="v2-lit-note-card"
			data-testid="lit-pinned-note"
			data-trail-id={note.id}
			data-status={note.status ?? "done"}
		>
			<StreamBar active={note.status === "pending"} />
			<div className="v2-lit-note-head">
				<span className="v2-lit-outline-seq">#{seq}</span>
				<span className="v2-lit-outline-tag">{tag}</span>
				<span className="v2-lit-note-page">{note.pageOrRange}</span>
				<span className="v2-lit-note-model">{note.modelUsed.split("/").pop() ?? note.modelUsed}</span>
				<button
					type="button"
					className="v2-lit-note-del"
					aria-label={t("literature.side.removeNote")}
					onClick={() => actions.onRemoveNote(note.id)}
				>
					×
				</button>
			</div>
			<blockquote className="v2-lit-note-src">{note.sourceText}</blockquote>
			<NoteBody
				note={note}
				onRetry={() => actions.onRetryNote(note.id)}
				onRemove={() => actions.onRemoveNote(note.id)}
			/>
			<div className="v2-lit-note-foot">
				<JumpSourceButton onClick={() => actions.onJumpSource(note.pageOrRange, note.sourceText)} />
				{!note.status && (
					<button type="button" className="v2-lit-link-btn" onClick={() => actions.onSaveNoteMemory(note)}>
						{t("literature.popover.saveMemory")}
					</button>
				)}
			</div>
		</article>
	);
}

export function HighlightsSection(props: {
	highlights: readonly ReaderHighlight[];
	onJumpSource: (pageOrRange: string, text: string) => void;
	onRemoveHighlight: (id: string) => void;
	onSaveHighlightMemory: (item: ReaderHighlight) => void;
}) {
	const t = useT();
	const { highlights, onJumpSource, onRemoveHighlight, onSaveHighlightMemory } = props;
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
					{highlights.map((item) => (
						<div key={item.id} className="v2-lit-hl-row">
							<mark className="v2-lit-hl-text">{item.text}</mark>
							<div className="v2-lit-hl-meta">
								<span className="v2-lit-note-page">{item.pageOrRange}</span>
								<JumpSourceButton onClick={() => onJumpSource(item.pageOrRange, item.text)} />
								<button type="button" className="v2-lit-link-btn" onClick={() => onSaveHighlightMemory(item)}>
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
					))}
				</div>
			)}
		</section>
	);
}
