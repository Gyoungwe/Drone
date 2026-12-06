import "./literature-popover.css";
import type { LiteratureTranslateResult } from "@drone/shared";
import type { CSSProperties } from "react";
import { useT } from "../../i18n";
import { clampFloatingLeft } from "../knowledge/use-reader-highlights";
import { StreamBar } from "../settings/parts";
import type { InlineTranslationState } from "./use-inline-translation";

export interface TranslationPopoverProps {
	state: InlineTranslationState | null;
	onClose: () => void;
	onRetry: () => void;
	onPinNote?: (payload: {
		sourceText: string;
		pageOrRange: string;
		mode: InlineTranslationState["mode"];
		result: LiteratureTranslateResult;
	}) => void;
	onSaveMemory?: (payload: {
		sourceText: string;
		pageOrRange: string;
		result: LiteratureTranslateResult;
	}) => void;
	onAskDragonfly?: (selection: { text: string; pageOrRange: string }) => void;
}

function PopoverBody({ state, onRetry }: { state: InlineTranslationState; onRetry: () => void }) {
	const t = useT();
	const loadingKey =
		state.mode === "explain" ? "literature.popover.loadingExplain" : "literature.popover.loading";
	return (
		<div className="v2-lit-pop-body">
			{state.loading && (
				<p className="v2-lit-pop-status" role="status">
					{t(loadingKey)}
				</p>
			)}
			{state.error && (
				<div className="v2-lit-pop-error" role="alert">
					<p>{state.error}</p>
					<button type="button" className="v2-cap-btn is-small" onClick={onRetry}>
						{t("literature.popover.retry")}
					</button>
				</div>
			)}
			{state.result && (
				<>
					<p className="v2-lit-pop-text">{state.result.translation}</p>
					{state.result.terms.length > 0 && (
						<section className="v2-lit-pop-terms" aria-label={t("literature.popover.termsTitle")}>
							{state.result.terms.map((item) => (
								<span key={`${item.term}:${item.meaning}`} className="v2-lit-term-chip">
									<strong>{item.term}</strong>
									<span>{item.meaning}</span>
								</span>
							))}
						</section>
					)}
				</>
			)}
		</div>
	);
}

function PopoverFooter({
	state,
	onPinNote,
	onSaveMemory,
	onAskDragonfly,
}: {
	state: InlineTranslationState;
	onPinNote?: TranslationPopoverProps["onPinNote"];
	onSaveMemory?: TranslationPopoverProps["onSaveMemory"];
	onAskDragonfly?: TranslationPopoverProps["onAskDragonfly"];
}) {
	const t = useT();
	const result = state.result;
	if (!result || (!onPinNote && !onSaveMemory && !onAskDragonfly)) return null;
	return (
		<footer className="v2-lit-pop-foot">
			{onPinNote ? (
				<button
					type="button"
					className="v2-cap-btn is-small"
					data-testid="lit-popover-pin"
					onClick={() =>
						onPinNote({ sourceText: state.text, pageOrRange: state.pageOrRange, mode: state.mode, result })
					}
				>
					{t("literature.popover.pinNote")}
				</button>
			) : (
				<span className="v2-lit-pop-synced" data-testid="lit-popover-auto-synced">
					{t("literature.popover.autoSynced")}
				</span>
			)}
			<div className="v2-lit-pop-foot-actions">
				{onAskDragonfly && (
					<button
						type="button"
						className="v2-cap-btn is-small"
						data-testid="lit-popover-ask-dragonfly"
						onClick={() => onAskDragonfly({ text: state.text, pageOrRange: state.pageOrRange })}
					>
						{t("literature.askDragonfly")}
					</button>
				)}
				{onSaveMemory && (
					<button
						type="button"
						className="v2-cap-btn is-primary is-small"
						data-testid="lit-popover-save-memory"
						onClick={() => onSaveMemory({ sourceText: state.text, pageOrRange: state.pageOrRange, result })}
					>
						{t("literature.popover.saveMemory")}
					</button>
				)}
			</div>
		</footer>
	);
}

/**
 * Quiet Monochrome academic translation & explanation popover card.
 * Clamped inside the reading canvas, dismissible via Escape or close button.
 */
export function TranslationPopover({
	state,
	onClose,
	onRetry,
	onPinNote,
	onSaveMemory,
	onAskDragonfly,
}: TranslationPopoverProps) {
	const t = useT();
	if (!state) return null;
	const titleKey =
		state.mode === "explain" ? "literature.popover.explainTitle" : "literature.popover.translateTitle";
	const clampedTop = Math.max(12, state.top + 44);
	const clampedLeft = clampFloatingLeft(state.left, state.containerWidth, 220, 12);
	const popStyle = { top: `${clampedTop}px`, "--float-left": `${clampedLeft}px` } as CSSProperties;

	return (
		<section
			className="v2-lit-popover"
			role="dialog"
			aria-label={t(titleKey)}
			data-testid="lit-translation-popover"
			style={popStyle}
			onMouseDown={(e) => e.stopPropagation()}
		>
			<header className="v2-lit-pop-head">
				<div className="v2-lit-pop-title-row">
					<span className="v2-lit-pop-title">{t(titleKey)}</span>
					<span className="v2-lit-pop-page">{state.pageOrRange}</span>
					{state.result?.modelUsed && (
						<span className="v2-lit-pop-model" title={state.result.modelUsed}>
							{state.result.modelUsed.split("/").pop() ?? state.result.modelUsed}
						</span>
					)}
					{state.fromCache && <span className="v2-lit-pop-cached">{t("literature.popover.cached")}</span>}
				</div>
				<button
					type="button"
					className="v2-lit-pop-close"
					aria-label={t("literature.popover.close")}
					title={`${t("literature.popover.close")} (Esc)`}
					onClick={onClose}
				>
					×
				</button>
			</header>
			<StreamBar active={state.loading} />
			<PopoverBody state={state} onRetry={onRetry} />
			<PopoverFooter
				state={state}
				onPinNote={onPinNote}
				onSaveMemory={onSaveMemory}
				onAskDragonfly={onAskDragonfly}
			/>
		</section>
	);
}
