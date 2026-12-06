import { type FormEvent, useState } from "react";
import { V2Button } from "../primitives";
import type { AnnotationToolState, LiteratureAnnotation } from "./literature-annotations";
import { useLitCopy } from "./literature-copy";

export interface LiteratureAnnotationsOverlayProps {
	tool: AnnotationToolState;
	pageAnnotations: readonly LiteratureAnnotation[];
	pendingQuote: string;
	onClearPendingQuote: () => void;
	onAddTextNote: (note: string, quote: string) => void;
	onRemoveAnnotation: (id: string) => void;
}

/** 当前页的莫兰迪标记列表与文字批注输入框（持久化到文献批注存储）。 */
export function LiteratureAnnotationsOverlay({
	tool,
	pageAnnotations,
	pendingQuote,
	onClearPendingQuote,
	onAddTextNote,
	onRemoveAnnotation,
}: LiteratureAnnotationsOverlayProps) {
	const copy = useLitCopy();
	const [draft, setDraft] = useState("");
	const showComposer = tool.mode === "text";

	const handleSubmit = (event: FormEvent) => {
		event.preventDefault();
		const trimmed = draft.trim();
		if (!trimmed) return;
		onAddTextNote(trimmed, pendingQuote);
		setDraft("");
		onClearPendingQuote();
	};

	if (!showComposer && pageAnnotations.length === 0) return null;

	return (
		<section
			className="v2-lit-ann-bar"
			data-testid="lit-annotations-overlay"
			aria-label={copy.mark.pageNotesTitle}
		>
			{showComposer && (
				<form className="v2-lit-ann-composer" data-testid="lit-text-note-composer" onSubmit={handleSubmit}>
					{pendingQuote && (
						<div className="v2-lit-ann-quote-preview">
							<span>“{pendingQuote.slice(0, 120)}”</span>
							<button
								type="button"
								className="v2-lit-ann-clear"
								aria-label={copy.mark.cancel}
								onClick={onClearPendingQuote}
							>
								×
							</button>
						</div>
					)}
					<div className="v2-lit-ann-input-row">
						<input
							type="text"
							className="v2-lit-ann-input"
							data-testid="lit-text-note-input"
							value={draft}
							onChange={(e) => setDraft(e.target.value)}
							placeholder={copy.mark.textPlaceholder}
						/>
						<V2Button
							type="submit"
							variant="primary"
							size="xs"
							data-testid="lit-text-note-submit"
							disabled={!draft.trim()}
						>
							{copy.mark.addTextNote}
						</V2Button>
					</div>
				</form>
			)}

			{pageAnnotations.length > 0 && (
				<div className="v2-lit-ann-list" data-testid="lit-annotation-list">
					{pageAnnotations.map((item) => (
						<div
							key={item.id}
							className={`v2-lit-ann-chip is-${item.kind}`}
							data-testid={`lit-annotation-${item.kind}`}
							style={
								item.kind === "underline"
									? { borderBottomColor: item.color, borderBottomWidth: `${item.width ?? 2}px` }
									: { borderInlineStartColor: item.color }
							}
						>
							<span className="v2-lit-ann-dot" style={{ backgroundColor: item.color }} aria-hidden="true" />
							<div className="v2-lit-ann-body">
								{item.text && <span className="v2-lit-ann-snippet">{item.text}</span>}
								{item.note && <p className="v2-lit-ann-note">{item.note}</p>}
							</div>
							<button
								type="button"
								className="v2-lit-ann-del"
								aria-label={copy.mark.deleteNote}
								title={copy.mark.deleteNote}
								onClick={() => onRemoveAnnotation(item.id)}
							>
								×
							</button>
						</div>
					))}
				</div>
			)}
		</section>
	);
}
