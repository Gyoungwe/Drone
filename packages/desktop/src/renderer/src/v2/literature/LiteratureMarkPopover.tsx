import type { RefObject } from "react";
import { useI18nStore } from "../../i18n";
import {
	type AnnotationMode,
	type AnnotationToolState,
	MORANDI_PALETTE,
	UNDERLINE_WIDTHS,
	type UnderlineWidth,
} from "./literature-annotations";
import { useLitCopy } from "./literature-copy";

export interface AnnotationPopoverPanelProps {
	popoverId: string;
	popoverRef: RefObject<HTMLDivElement | null>;
	onToggle: (open: boolean) => void;
	tool: AnnotationToolState;
	onChange: (next: AnnotationToolState) => void;
	highlightOnTranslate: boolean;
	onToggleHighlightOnTranslate: () => void;
	onClose: () => void;
}

function MorandiSwatchPicker({
	label,
	lang,
	activeColor,
	onSelect,
}: {
	label: string;
	lang: string;
	activeColor: string;
	onSelect: (hex: string) => void;
}) {
	return (
		<div className="v2-lit-popover-section">
			<span className="v2-lit-popover-label">{label}</span>
			<div className="v2-lit-swatch-row">
				{MORANDI_PALETTE.map((swatch) => {
					const selected = activeColor.toLowerCase() === swatch.hex.toLowerCase();
					const name = lang === "en" ? swatch.labelEn : swatch.labelZh;
					return (
						<button
							key={swatch.id}
							type="button"
							className={`v2-lit-swatch${selected ? " is-selected" : ""}`}
							style={{ backgroundColor: swatch.hex }}
							aria-label={name}
							aria-pressed={selected}
							title={name}
							data-testid={`lit-morandi-swatch-${swatch.id}`}
							onClick={() => onSelect(swatch.hex)}
						/>
					);
				})}
			</div>
		</div>
	);
}

/** 标记工具浮层：高亮 / 下划线（莫兰迪色板 + 三档粗细）/ 文字批注 + 译后自动高亮。 */
export function AnnotationPopoverPanel({
	popoverId,
	popoverRef,
	onToggle,
	tool,
	onChange,
	highlightOnTranslate,
	onToggleHighlightOnTranslate,
	onClose,
}: AnnotationPopoverPanelProps) {
	const copy = useLitCopy();
	const lang = useI18nStore((s) => s.language);
	const activeColor = tool.mode === "underline" ? tool.underlineColor : tool.highlightColor;
	const modes: Array<{ id: AnnotationMode; label: string }> = [
		{ id: "highlight", label: copy.mark.highlight },
		{ id: "underline", label: copy.mark.underline },
		{ id: "text", label: copy.mark.text },
		{ id: "none", label: copy.mark.off },
	];
	const widthLabel = (w: UnderlineWidth) =>
		w === 1 ? copy.mark.thin : w === 2 ? copy.mark.medium : copy.mark.thick;
	const selectColor = (hex: string) =>
		onChange(
			tool.mode === "underline"
				? { ...tool, underlineColor: hex }
				: { ...tool, mode: tool.mode === "none" ? "highlight" : tool.mode, highlightColor: hex },
		);

	return (
		<div
			id={popoverId}
			ref={popoverRef}
			popover="auto"
			className="v2-lit-tool-popover is-anchor-annotate"
			data-testid="lit-annotate-popover"
			role="dialog"
			aria-label={copy.mark.label}
			onToggle={(event) => onToggle(event.newState === "open")}
		>
			<div className="v2-lit-popover-section">
				<div className="v2-lit-popover-seg">
					{modes.map((m) => (
						<button
							key={m.id}
							type="button"
							className={`v2-lit-popover-seg-btn${tool.mode === m.id ? " is-active" : ""}`}
							aria-pressed={tool.mode === m.id}
							data-testid={`lit-mark-mode-${m.id}`}
							onClick={() => {
								onChange({ ...tool, mode: m.id });
								if (m.id === "none") onClose();
							}}
						>
							{m.label}
						</button>
					))}
				</div>
			</div>
			{(tool.mode === "highlight" || tool.mode === "underline" || tool.mode === "text") && (
				<MorandiSwatchPicker
					label={copy.mark.color}
					lang={lang}
					activeColor={activeColor}
					onSelect={selectColor}
				/>
			)}
			{tool.mode === "underline" && (
				<div className="v2-lit-popover-section">
					<span className="v2-lit-popover-label">{copy.mark.thickness}</span>
					<div className="v2-lit-popover-seg">
						{UNDERLINE_WIDTHS.map((w) => (
							<button
								key={w}
								type="button"
								className={`v2-lit-popover-seg-btn${tool.underlineWidth === w ? " is-active" : ""}`}
								aria-pressed={tool.underlineWidth === w}
								data-testid={`lit-ul-width-${w}`}
								onClick={() => onChange({ ...tool, underlineWidth: w })}
							>
								<span className="v2-lit-ul-preview" style={{ borderBottomWidth: `${w}px` }} />
								<span>{widthLabel(w)}</span>
							</button>
						))}
					</div>
				</div>
			)}
			{tool.mode === "text" && <p className="v2-lit-popover-hint">{copy.mark.textGuide}</p>}
			<div className="v2-lit-popover-foot">
				<button
					type="button"
					className={`v2-lit-popover-toggle${highlightOnTranslate ? " is-active" : ""}`}
					aria-pressed={highlightOnTranslate}
					data-testid="lit-highlight-on-translate-toggle"
					onClick={onToggleHighlightOnTranslate}
				>
					<span>{copy.mark.highlightOnTranslate}</span>
					<span className="v2-lit-popover-check">{highlightOnTranslate ? "✓" : ""}</span>
				</button>
			</div>
		</div>
	);
}
