import "./literature-popover.css";
import type { LiteratureTranslateResult } from "@drone/shared";
import type { CSSProperties } from "react";
import { useT } from "../../i18n";
import { clampFloatingLeft } from "../knowledge/use-reader-highlights";
import { MetaTag, PopoverCard, V2Button } from "../primitives";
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
					<V2Button size="xs" onClick={onRetry}>
						{t("literature.popover.retry")}
					</V2Button>
				</div>
			)}
			{state.result && (
				<>
					<p className="v2-lit-pop-text">{state.result.translation}</p>
					{state.result.terms.length > 0 && (
						<section className="v2-lit-pop-terms" aria-label={t("literature.popover.termsTitle")}>
							{state.result.terms.map((item) => (
								<MetaTag key={`${item.term}:${item.meaning}`} className="v2-lit-term-chip">
									<strong>{item.term}</strong> <span>{item.meaning}</span>
								</MetaTag>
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
				<V2Button
					size="xs"
					data-testid="lit-popover-pin"
					onClick={() =>
						onPinNote({ sourceText: state.text, pageOrRange: state.pageOrRange, mode: state.mode, result })
					}
				>
					{t("literature.popover.pinNote")}
				</V2Button>
			) : (
				<span className="v2-lit-pop-synced" data-testid="lit-popover-auto-synced">
					{t("literature.popover.autoSynced")}
				</span>
			)}
			<div className="v2-lit-pop-foot-actions">
				{onAskDragonfly && (
					<V2Button
						size="xs"
						data-testid="lit-popover-ask-dragonfly"
						onClick={() => onAskDragonfly({ text: state.text, pageOrRange: state.pageOrRange })}
					>
						{t("literature.askDragonfly")}
					</V2Button>
				)}
				{onSaveMemory && (
					<V2Button
						variant="primary"
						size="xs"
						data-testid="lit-popover-save-memory"
						onClick={() => onSaveMemory({ sourceText: state.text, pageOrRange: state.pageOrRange, result })}
					>
						{t("literature.popover.saveMemory")}
					</V2Button>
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
	const anchorStyle = {
		position: "absolute",
		top: `${clampedTop}px`,
		left: `${clampedLeft}px`,
		anchorName: "--lit-trans-anchor",
	} as CSSProperties;

	return (
		<>
			<div style={anchorStyle} aria-hidden="true" />
			<PopoverCard
				mode="manual"
				open
				anchorName="--lit-trans-anchor"
				placement="bottom-start"
				ariaLabel={t(titleKey)}
				className="v2-lit-popover"
				testId="lit-translation-popover"
			>
				<div role="dialog" aria-label={t(titleKey)} onMouseDown={(e) => e.stopPropagation()}>
					<header className="v2-lit-pop-head">
						<div className="v2-lit-pop-title-row">
							<span className="v2-lit-pop-title">{t(titleKey)}</span>
							<span className="v2-lit-pop-page">{state.pageOrRange}</span>
							{state.result?.modelUsed && (
								<MetaTag title={state.result.modelUsed}>
									{state.result.modelUsed.split("/").pop() ?? state.result.modelUsed}
								</MetaTag>
							)}
							{state.fromCache && <span className="v2-lit-pop-cached">{t("literature.popover.cached")}</span>}
						</div>
						<V2Button
							variant="ghost"
							size="xs"
							iconOnly
							className="v2-lit-pop-close"
							aria-label={t("literature.popover.close")}
							title={`${t("literature.popover.close")} (Esc)`}
							onClick={onClose}
						>
							×
						</V2Button>
					</header>
					<StreamBar active={state.loading} />
					<PopoverBody state={state} onRetry={onRetry} />
					<PopoverFooter
						state={state}
						onPinNote={onPinNote}
						onSaveMemory={onSaveMemory}
						onAskDragonfly={onAskDragonfly}
					/>
				</div>
			</PopoverCard>
		</>
	);
}
