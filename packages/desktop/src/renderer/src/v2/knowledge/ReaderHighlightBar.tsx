import { useT } from "../../i18n";
import type { KbDocument, ReaderHighlight } from "./types";
import type { KnView } from "./use-kn-view";
import type { ActiveSelection } from "./use-reader-highlights";

/** 阅读器划词浮动工具条与已标注高亮条（MD 与 PDF 共用，去重且统一交互）。 */

export function SelectionFloatBar({
	selection,
	doc,
	view,
	onHighlight,
	onClear,
}: {
	selection: ActiveSelection | null;
	doc: KbDocument;
	view: KnView;
	onHighlight: (text: string, pageOrRange: string) => void;
	onClear: () => void;
}) {
	const t = useT();
	if (!selection) return null;
	return (
		<div
			className="v2-kn-sel-bar"
			role="toolbar"
			aria-label={t("memoryPage.v2.reader.selectionToolbar")}
			data-testid="kn-selection-toolbar"
			style={{ top: `${selection.top}px`, left: `${selection.left}px` }}
		>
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
			<button
				type="button"
				className="v2-cap-btn is-primary is-small"
				onMouseDown={(e) => e.preventDefault()}
				onClick={() => {
					onHighlight(selection.text, selection.pageOrRange);
					void view.actions.saveSelectionMemory(doc, selection.text, selection.pageOrRange);
					onClear();
				}}
			>
				{t("memoryPage.v2.reader.saveAsMemory")}
			</button>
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
