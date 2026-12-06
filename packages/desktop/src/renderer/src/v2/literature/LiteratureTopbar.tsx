import type { MouseEvent } from "react";
import { type ContextMenuGroups, useContextMenuStore } from "../../components/ui/ContextMenu";
import { useT } from "../../i18n";
import type { OpenLiteraturePaper } from "./LiteratureCanvas";
import type { LiteratureSideTab } from "./LiteratureSidePane";
import { LiteratureReaderTools } from "./LiteratureToolPopovers";
import type { AnnotationToolState } from "./literature-annotations";
import type { RecentPaper } from "./literature-storage";
import type { TranslationPlacement } from "./use-literature-prefs";

export function openRecentContextMenu(
	event: MouseEvent<HTMLButtonElement>,
	recent: readonly RecentPaper[],
	activePath: string | undefined,
	emptyLabel: string,
	onOpen: (target: { path: string; title?: string; page?: number; cwd?: string }) => void,
) {
	const rect = event.currentTarget.getBoundingClientRect();
	const groups: ContextMenuGroups =
		recent.length === 0
			? [[{ id: "recent-empty", label: emptyLabel, disabled: true, onSelect: () => undefined }]]
			: [
					recent.map((item) => ({
						id: `recent-${item.path}`,
						label: item.title,
						hint: item.ext,
						checked: activePath === item.path,
						onSelect: () =>
							onOpen({ path: item.path, title: item.title, page: item.lastPage, cwd: item.cwd }),
					})),
				];
	useContextMenuStore.getState().open(rect.left, rect.bottom + 6, groups);
}

export interface LiteratureTopbarProps {
	mode: "shelf" | "reader";
	shelfCount: number;
	paper: OpenLiteraturePaper | null;
	annotationTool: AnnotationToolState;
	onAnnotationToolChange: (next: AnnotationToolState) => void;
	highlightOnTranslate: boolean;
	onToggleHighlight: () => void;
	selectionTranslateEnabled: boolean;
	onToggleSelectionTranslate: () => void;
	translationPlacement: TranslationPlacement;
	onTranslationPlacementChange: (next: TranslationPlacement) => void;
	parallelMode: boolean;
	onToggleParallelMode: () => void;
	onBackToShelf: () => void;
	onContinueReading: () => void;
	onPickFile: () => void;
	onOpenRecent: (event: MouseEvent<HTMLButtonElement>) => void;
	onAskBot: () => void;
}

function ShelfTopbar(props: LiteratureTopbarProps) {
	const t = useT();
	return (
		<div className="v2-lit-topbar" role="toolbar" aria-label={t("literature.shelf.title")}>
			<div className="v2-lit-topbar-group">
				<span className="v2-lit-shelf-heading">{t("literature.shelf.title")}</span>
				<span className="v2-lit-shelf-count" data-testid="lit-shelf-count">
					{props.shelfCount}
				</span>
				{props.paper && (
					<button
						type="button"
						className="v2-cap-btn is-small v2-lit-continue-btn"
						data-testid="lit-continue-reading"
						title={props.paper.path}
						onClick={props.onContinueReading}
					>
						<span className="v2-lit-continue-text">
							{t("literature.shelf.continueReading", { title: props.paper.title })}
						</span>
						<span aria-hidden="true">→</span>
					</button>
				)}
			</div>
			<div className="v2-lit-topbar-group">
				<button
					type="button"
					className="v2-cap-btn is-primary is-small"
					data-testid="lit-open-file"
					onClick={props.onPickFile}
				>
					{t("literature.shelf.importBtn")}
				</button>
			</div>
		</div>
	);
}

export function LiteratureTopbar(props: LiteratureTopbarProps) {
	const t = useT();
	if (props.mode === "shelf") return <ShelfTopbar {...props} />;
	const { paper } = props;
	return (
		<div className="v2-lit-topbar" role="toolbar" aria-label={t("literature.title")}>
			<div className="v2-lit-topbar-group">
				<button
					type="button"
					className="v2-cap-btn is-small"
					data-testid="lit-back-to-shelf"
					title={t("literature.shelf.backToShelfHint")}
					onClick={props.onBackToShelf}
				>
					← {t("literature.shelf.backToShelf")}
				</button>
				<button
					type="button"
					className="v2-cap-btn is-small"
					data-testid="lit-open-file"
					onClick={props.onPickFile}
				>
					{t("literature.openFile")}
				</button>
				<button
					type="button"
					className="v2-cap-btn is-small"
					data-testid="lit-recent-btn"
					onClick={props.onOpenRecent}
				>
					{t("literature.recentLabel")} ▾
				</button>
				{paper && (
					<span className="v2-lit-doc-title" title={paper.path}>
						{paper.title}
					</span>
				)}
			</div>
			<LiteratureReaderTools
				hasPaper={Boolean(paper)}
				annotationTool={props.annotationTool}
				onAnnotationToolChange={props.onAnnotationToolChange}
				highlightOnTranslate={props.highlightOnTranslate}
				onToggleHighlightOnTranslate={props.onToggleHighlight}
				selectionTranslateEnabled={props.selectionTranslateEnabled}
				onToggleSelectionTranslate={props.onToggleSelectionTranslate}
				translationPlacement={props.translationPlacement}
				onTranslationPlacementChange={props.onTranslationPlacementChange}
				parallelMode={props.parallelMode}
				onToggleParallelMode={props.onToggleParallelMode}
				onAskPaper2Agent={props.onAskBot}
			/>
		</div>
	);
}

export function LiteratureSideTabs({
	tab,
	onChange,
}: {
	tab: LiteratureSideTab;
	onChange: (t: LiteratureSideTab) => void;
}) {
	const t = useT();
	const tabs: Array<{ id: LiteratureSideTab; label: string }> = [
		{ id: "notes", label: t("literature.side.tabNotes") },
		{ id: "dragonfly", label: t("literature.side.tabDragonfly") },
	];
	return (
		<div className="v2-lit-side-tabs" role="tablist" aria-label={t("literature.side.label")}>
			{tabs.map((item) => (
				<button
					key={item.id}
					type="button"
					role="tab"
					aria-selected={tab === item.id}
					data-testid={`lit-tab-${item.id}`}
					className={`v2-lit-side-tab${tab === item.id ? " is-active" : ""}`}
					onClick={() => onChange(item.id)}
				>
					{item.label}
				</button>
			))}
		</div>
	);
}
