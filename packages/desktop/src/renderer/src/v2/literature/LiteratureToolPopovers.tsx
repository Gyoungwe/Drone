import { useEffect, useRef, useState } from "react";
import { AnnotationPopoverPanel } from "./LiteratureMarkPopover";
import type { AnnotationToolState } from "./literature-annotations";
import { useLitCopy } from "./literature-copy";
import { TranslationModelChip } from "./TranslationModelChip";
import type { TranslationPlacement } from "./use-literature-prefs";

export interface LiteratureReaderToolsProps {
	hasPaper: boolean;
	annotationTool: AnnotationToolState;
	onAnnotationToolChange: (next: AnnotationToolState) => void;
	highlightOnTranslate: boolean;
	onToggleHighlightOnTranslate: () => void;
	selectionTranslateEnabled: boolean;
	onToggleSelectionTranslate: () => void;
	translationPlacement: TranslationPlacement;
	onTranslationPlacementChange: (next: TranslationPlacement) => void;
	parallelMode: boolean;
	onToggleParallelMode: () => void;
	onAskPaper2Agent: () => void;
}

function MarkIcon() {
	return (
		<svg
			width="15"
			height="15"
			viewBox="0 0 16 16"
			fill="none"
			stroke="currentColor"
			strokeWidth="1.4"
			aria-hidden="true"
		>
			<path
				strokeLinecap="round"
				strokeLinejoin="round"
				d="M11.3 2.3a1.5 1.5 0 0 1 2.1 2.1L6.2 11.6 3 12.5l.9-3.2 7.4-7Z"
			/>
			<path strokeLinecap="round" d="M2.5 14h11" />
		</svg>
	);
}

function AgentSparkIcon() {
	return (
		<svg
			width="13"
			height="13"
			viewBox="0 0 16 16"
			fill="none"
			stroke="currentColor"
			strokeWidth="1.4"
			aria-hidden="true"
		>
			<path
				strokeLinecap="round"
				strokeLinejoin="round"
				d="M8 1.8 9.6 6.4 14.2 8 9.6 9.6 8 14.2 6.4 9.6 1.8 8 6.4 6.4 8 1.8Z"
			/>
		</svg>
	);
}

function TranslatePlacementPopover({
	placement,
	onChange,
	onClose,
}: {
	placement: TranslationPlacement;
	onChange: (next: TranslationPlacement) => void;
	onClose: () => void;
}) {
	const copy = useLitCopy();
	const options: Array<{ id: TranslationPlacement; label: string }> = [
		{ id: "inline", label: copy.translate.inline },
		{ id: "sidebar", label: copy.translate.sidebar },
	];
	return (
		<div
			className="v2-lit-tool-popover is-compact"
			data-testid="lit-translate-placement-popover"
			role="dialog"
			aria-label={copy.translate.placementTitle}
		>
			<span className="v2-lit-popover-label">{copy.translate.placementTitle}</span>
			<div className="v2-lit-popover-list">
				{options.map((opt) => (
					<button
						key={opt.id}
						type="button"
						className={`v2-lit-popover-toggle${placement === opt.id ? " is-active" : ""}`}
						aria-pressed={placement === opt.id}
						data-testid={`lit-translate-placement-${opt.id}`}
						onClick={() => {
							onChange(opt.id);
							onClose();
						}}
					>
						<span>{opt.label}</span>
						<span className="v2-lit-popover-check">{placement === opt.id ? "✓" : ""}</span>
					</button>
				))}
			</div>
		</div>
	);
}

function useDismissablePanel() {
	const [openPanel, setOpenPanel] = useState<"annotate" | "translate" | null>(null);
	const wrapRef = useRef<HTMLDivElement>(null);
	useEffect(() => {
		if (!openPanel) return;
		const onDown = (event: MouseEvent) => {
			if (wrapRef.current && !wrapRef.current.contains(event.target as Node)) setOpenPanel(null);
		};
		const onKey = (event: KeyboardEvent) => {
			if (event.key === "Escape") setOpenPanel(null);
		};
		document.addEventListener("mousedown", onDown);
		window.addEventListener("keydown", onKey);
		return () => {
			document.removeEventListener("mousedown", onDown);
			window.removeEventListener("keydown", onKey);
		};
	}, [openPanel]);
	const togglePanel = (panel: "annotate" | "translate") =>
		setOpenPanel((cur) => (cur === panel ? null : panel));
	return { openPanel, setOpenPanel, wrapRef, togglePanel };
}

function TranslateToolAnchor(props: {
	enabled: boolean;
	placement: LiteratureReaderToolsProps["translationPlacement"];
	open: boolean;
	onToggle: () => void;
	onToggleMenu: () => void;
	onPlacementChange: LiteratureReaderToolsProps["onTranslationPlacementChange"];
	onClose: () => void;
}) {
	const copy = useLitCopy();
	return (
		<div className="v2-lit-tool-anchor v2-lit-split-tool">
			<button
				type="button"
				className={`v2-lit-glyph-tool${props.enabled ? " is-active" : ""}`}
				aria-pressed={props.enabled}
				aria-label={copy.translate.label}
				title={copy.translate.hint}
				data-testid="lit-tool-translate"
				onClick={props.onToggle}
			>
				{copy.translate.glyph}
			</button>
			<button
				type="button"
				className="v2-lit-glyph-caret"
				aria-expanded={props.open}
				aria-label={copy.translate.placementTitle}
				title={copy.translate.placementTitle}
				data-testid="lit-tool-translate-menu"
				onClick={props.onToggleMenu}
			>
				▾
			</button>
			{props.open && (
				<TranslatePlacementPopover
					placement={props.placement}
					onChange={props.onPlacementChange}
					onClose={props.onClose}
				/>
			)}
		</div>
	);
}

/** 顶栏右侧精致工具条：标记图标 + 译字图标 + 全字图标 + 翻译模型 + Paper2Agent 提问。 */
export function LiteratureReaderTools(props: LiteratureReaderToolsProps) {
	const copy = useLitCopy();
	const { openPanel, setOpenPanel, wrapRef, togglePanel } = useDismissablePanel();
	const activeMarkColor =
		props.annotationTool.mode === "underline"
			? props.annotationTool.underlineColor
			: props.annotationTool.highlightColor;
	const markActive = props.annotationTool.mode !== "none";

	return (
		<div ref={wrapRef} className="v2-lit-topbar-group v2-lit-tool-strip">
			<div className="v2-lit-tool-anchor">
				<button
					type="button"
					className={`v2-lit-icon-tool${markActive ? " is-active" : ""}`}
					aria-pressed={markActive}
					aria-expanded={openPanel === "annotate"}
					aria-label={copy.mark.label}
					title={copy.mark.hint}
					data-testid="lit-tool-annotate"
					onClick={() => togglePanel("annotate")}
				>
					<MarkIcon />
					{markActive && (
						<span
							className="v2-lit-icon-dot"
							style={{ backgroundColor: activeMarkColor }}
							aria-hidden="true"
						/>
					)}
				</button>
				{openPanel === "annotate" && (
					<AnnotationPopoverPanel
						tool={props.annotationTool}
						onChange={props.onAnnotationToolChange}
						highlightOnTranslate={props.highlightOnTranslate}
						onToggleHighlightOnTranslate={props.onToggleHighlightOnTranslate}
						onClose={() => setOpenPanel(null)}
					/>
				)}
			</div>
			<TranslateToolAnchor
				enabled={props.selectionTranslateEnabled}
				placement={props.translationPlacement}
				open={openPanel === "translate"}
				onToggle={props.onToggleSelectionTranslate}
				onToggleMenu={() => togglePanel("translate")}
				onPlacementChange={props.onTranslationPlacementChange}
				onClose={() => setOpenPanel(null)}
			/>
			<button
				type="button"
				className={`v2-lit-glyph-tool${props.parallelMode ? " is-active" : ""}`}
				aria-pressed={props.parallelMode}
				aria-label={copy.parallel.label}
				title={copy.parallel.hint}
				data-testid="lit-tool-parallel"
				onClick={props.onToggleParallelMode}
			>
				{copy.parallel.glyph}
			</button>
			<TranslationModelChip />
			<button
				type="button"
				className="v2-cap-btn is-primary is-small v2-lit-p2a-btn"
				disabled={!props.hasPaper}
				title={copy.paper2agent.hint}
				data-testid="lit-ask-dragonfly-btn"
				onClick={props.onAskPaper2Agent}
			>
				<AgentSparkIcon />
				<span>{copy.paper2agent.label}</span>
			</button>
		</div>
	);
}
