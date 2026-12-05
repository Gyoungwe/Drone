import type { LiteratureTranslateMode } from "@drone/shared";
import type { CSSProperties } from "react";
import { useT } from "../../i18n";
import type { KbDocument, ReaderHighlight } from "./types";
import type { KnView } from "./use-kn-view";
import type { ActiveSelection } from "./use-reader-highlights";
import { clampFloatingLeft } from "./use-reader-highlights";

/** 阅读器划词浮动工具条与已标注高亮条（文献阅读台与知识库 MD/PDF 共用）。 */

export function SelectionFloatBar({
	selection,
	doc,
	view,
	onHighlight,
	onClear,
	onTranslate,
	onSaveMemory,
	onAskDragonfly,
}: {
	selection: ActiveSelection | null;
	doc?: KbDocument;
	view?: KnView;
	onHighlight: (text: string, pageOrRange: string) => void;
	onClear: () => void;
	onTranslate?: (selection: ActiveSelection, mode: LiteratureTranslateMode) => void;
	onSaveMemory?: (text: string, pageOrRange: string) => void;
	onAskDragonfly?: (selection: ActiveSelection) => void;
}) {
	const t = useT();
	if (!selection) return null;
	const handleSaveMemory = () => {
		onHighlight(selection.text, selection.pageOrRange);
		if (onSaveMemory) onSaveMemory(selection.text, selection.pageOrRange);
		else if (doc && view) void view.actions.saveSelectionMemory(doc, selection.text, selection.pageOrRange);
		onClear();
	};
	const safeLeft = clampFloatingLeft(selection.left, selection.containerWidth, onTranslate ? 185 : 110, 12);
	const barStyle = { top: `${selection.top}px`, "--float-left": `${safeLeft}px` } as CSSProperties;
	return (
		<div
			className="v2-kn-sel-bar"
			role="toolbar"
			aria-label={t("memoryPage.v2.reader.selectionToolbar")}
			data-testid="kn-selection-toolbar"
			style={barStyle}
		>
			{onTranslate && (
				<>
					<button
						type="button"
						className="v2-cap-btn is-primary is-small"
						data-testid="sel-bar-translate"
						onMouseDown={(e) => e.preventDefault()}
						onClick={() => onTranslate(selection, "translate")}
					>
						{t("literature.toolbar.translate")}
					</button>
					<button
						type="button"
						className="v2-cap-btn is-small"
						data-testid="sel-bar-explain"
						onMouseDown={(e) => e.preventDefault()}
						onClick={() => onTranslate(selection, "explain")}
					>
						{t("literature.toolbar.explain")}
					</button>
				</>
			)}
			<button
				type="button"
				className="v2-cap-btn is-small"
				onMouseDown={(e) => e.preventDefault()}
				onClick={() => {
					onHighlight(selection.text, selection.pageOrRange);
					onClear();
				}}
			>
				{t("memoryPage.v2.reader.highlightSelection")}
			</button>
			{(onSaveMemory || (doc && view)) && (
				<button
					type="button"
					className={`v2-cap-btn is-small${onTranslate ? "" : " is-primary"}`}
					onMouseDown={(e) => e.preventDefault()}
					onClick={handleSaveMemory}
				>
					{t("memoryPage.v2.reader.saveAsMemory")}
				</button>
			)}
			{onAskDragonfly && (
				<button
					type="button"
					className="v2-cap-btn is-small"
					data-testid="sel-bar-ask-dragonfly"
					onMouseDown={(e) => e.preventDefault()}
					onClick={() => {
						onAskDragonfly(selection);
						onClear();
					}}
				>
					{t("literature.toolbar.askDragonfly")}
				</button>
			)}
		</div>
	);
}

export function HighlightStrip({
	highlights,
	doc,
	view,
	onRemove,
}: {
	highlights: readonly ReaderHighlight[];
	doc: KbDocument;
	view: KnView;
	onRemove: (id: string) => void;
}) {
	const t = useT();
	if (highlights.length === 0) return null;
	return (
		<section className="v2-kn-hl-strip" aria-label={t("memoryPage.v2.reader.highlightsTitle")}>
			<div className="v2-kn-hl-head">
				<span>{t("memoryPage.v2.reader.highlightsCount", { count: highlights.length })}</span>
			</div>
			<div className="v2-kn-hl-list">
				{highlights.map((item) => (
					<div key={item.id} className="v2-kn-hl-item">
						<mark className="v2-kn-hl-mark">{item.text}</mark>
						<span className="v2-kn-mono v2-kn-faint">{item.pageOrRange}</span>
						<button
							type="button"
							className="v2-kn-link"
							onClick={() => void view.actions.saveSelectionMemory(doc, item.text, item.pageOrRange)}
						>
							{t("memoryPage.v2.reader.saveAsMemory")}
						</button>
						<button
							type="button"
							className="v2-kn-hl-del"
							aria-label={t("memoryPage.v2.reader.removeHighlight")}
							onClick={() => onRemove(item.id)}
						>
							×
						</button>
					</div>
				))}
			</div>
		</section>
	);
}
