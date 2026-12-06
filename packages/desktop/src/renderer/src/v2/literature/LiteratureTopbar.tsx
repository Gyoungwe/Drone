import type { MouseEvent } from "react";
import { type ContextMenuGroups, useContextMenuStore } from "../../components/ui/ContextMenu";
import { useT } from "../../i18n";
import { CountBadge, UnderlineTabs, V2Button } from "../primitives";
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
				<CountBadge count={props.shelfCount} testId="lit-shelf-count" />
				{props.paper && (
					<V2Button
						size="xs"
						className="v2-lit-continue-btn"
						data-testid="lit-continue-reading"
						title={props.paper.path}
						onClick={props.onContinueReading}
					>
						<span className="v2-lit-continue-text">
							{t("literature.shelf.continueReading", { title: props.paper.title })}
						</span>
						<span aria-hidden="true">→</span>
					</V2Button>
				)}
			</div>
			<div className="v2-lit-topbar-group">
				<V2Button variant="primary" size="xs" data-testid="lit-open-file" onClick={props.onPickFile}>
					{t("literature.shelf.importBtn")}
				</V2Button>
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
				<V2Button
					size="xs"
					data-testid="lit-back-to-shelf"
					title={t("literature.shelf.backToShelfHint")}
					onClick={props.onBackToShelf}
				>
					← {t("literature.shelf.backToShelf")}
				</V2Button>
				<V2Button size="xs" data-testid="lit-open-file" onClick={props.onPickFile}>
					{t("literature.openFile")}
				</V2Button>
				<V2Button size="xs" data-testid="lit-recent-btn" onClick={props.onOpenRecent}>
					{t("literature.recentLabel")} ▾
				</V2Button>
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
		<UnderlineTabs<LiteratureSideTab>
			className="v2-lit-side-tabs"
			ariaLabel={t("literature.side.label")}
			value={tab}
			tabs={tabs.map((item) => ({
				id: item.id,
				label: <span data-testid={`lit-tab-${item.id}`}>{item.label}</span>,
			}))}
			onChange={onChange}
		/>
	);
}
