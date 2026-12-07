import type { KnowledgeTidyFileChangeView, KnowledgeTidyPlanSummaryView } from "@drone/shared";
import { useI18nStore, useT } from "../../i18n";
import { localizeRuntimeMessage } from "../../i18n/localize-runtime-message";
import { FilterPillGroup, InlineBanner, StatusChip, V2Button } from "../primitives";
import { StreamBar } from "../settings/parts";
import { DiffPreviewPane } from "./DiffPreviewPane";
import { ALL_TIDY_CATEGORIES, useTidyPlanState } from "./use-tidy-plan";

export interface TidyPlanTabProps {
	revision: number | null;
	cwd?: string;
	onMutated: () => void;
	autoScan?: boolean;
}

function TidyFileList(props: {
	files: readonly KnowledgeTidyFileChangeView[];
	plan: KnowledgeTidyPlanSummaryView | null;
	selectedPath: string | null;
	excluded: ReadonlySet<string>;
	onSelect: (path: string) => void;
	onToggleExclude: (path: string) => void;
}) {
	const { files, plan, selectedPath, excluded, onSelect, onToggleExclude } = props;
	const t = useT();
	return (
		<div className="v2-kn-tidy-list" data-testid="v2-kn-tidy-file-list">
			<div className="v2-kn-tidy-list-head">
				{t("memoryPage.v2.tidy.affectedFiles", { count: files.length })}
			</div>
			{files.map((file) => (
				<div key={file.path} className={`v2-kn-tidy-file${selectedPath === file.path ? " is-selected" : ""}`}>
					<input
						type="checkbox"
						checked={!excluded.has(file.path)}
						aria-label={file.path}
						onChange={() => onToggleExclude(file.path)}
					/>
					<button type="button" className="v2-kn-tidy-file-btn" onClick={() => onSelect(file.path)}>
						<span className="v2-kn-mono">{file.path}</span>
						<span className="v2-kn-tidy-tags">{file.categories.join(" · ")}</span>
					</button>
				</div>
			))}
			{plan?.moveList && plan.moveList.length > 0 && (
				<div className="v2-kn-moves-box">
					<div className="v2-kn-tidy-list-head">
						{t("memoryPage.v2.tidy.movesTitle", { count: plan.moveList.length })}
					</div>
					{plan.moveList.map((m) => (
						<div key={`${m.from}->${m.to}`} className="v2-kn-move-row">
							<span className="v2-kn-mono">{m.from}</span>
							<span>→</span>
							<span className="v2-kn-mono">{m.to}</span>
						</div>
					))}
				</div>
			)}
		</div>
	);
}

function TidyToolbar(props: {
	busy: boolean;
	revision: number | null;
	categories: Set<string>;
	onToggleCategory: (cat: string) => void;
	onHealthCheck: () => void;
	onGeneratePlan: () => void;
}) {
	const t = useT();
	return (
		<div className="v2-kn-tidy-controls">
			<FilterPillGroup
				mode="multi"
				ariaLabel={t("memoryPage.v2.tidy.catGroupLabel")}
				items={ALL_TIDY_CATEGORIES.map((cat) => ({
					id: cat,
					label: t(`memoryPage.v2.tidy.cat.${cat}`),
					active: props.categories.has(cat),
				}))}
				onToggle={props.onToggleCategory}
			/>
			<div className="v2-kn-row">
				<V2Button
					size="sm"
					disabled={props.busy}
					onClick={props.onHealthCheck}
					data-testid="v2-kn-health-btn"
				>
					{t("memoryPage.v2.tidy.healthBtn")}
				</V2Button>
				<V2Button
					size="sm"
					variant="primary"
					disabled={props.busy || props.categories.size === 0 || props.revision === null}
					onClick={props.onGeneratePlan}
					data-testid="v2-kn-plan-btn"
				>
					{t("memoryPage.v2.tidy.planBtn")}
				</V2Button>
			</div>
		</div>
	);
}

function TidyHealthBanner({ entries }: { entries: readonly [string, number][] }) {
	const t = useT();
	return (
		<InlineBanner tone={entries.length === 0 ? "ok" : "warn"} testId="v2-kn-health-strip">
			{entries.length === 0 ? (
				<StatusChip tone="ok">{t("memoryPage.v2.tidy.healthClean")}</StatusChip>
			) : (
				<div className="v2-kn-row">
					{entries.map(([key, count]) => (
						<span key={key} className="v2-kn-health-card">
							<span>{key}</span>
							<strong>{count}</strong>
						</span>
					))}
				</div>
			)}
		</InlineBanner>
	);
}

/** 整理预览与体检页签：只读体检计数 + 生成整理方案 + 左侧文件勾选/移动清单 + 右侧实时 Unified Diff 预览 + 原子应用。 */
export function TidyPlanTab({ revision, cwd, onMutated, autoScan = false }: TidyPlanTabProps) {
	const t = useT();
	const language = useI18nStore((s) => s.language);
	const s = useTidyPlanState(revision, cwd, onMutated, autoScan);
	const activeFile = s.files.find((f) => f.path === s.selectedPath) ?? s.files[0] ?? null;
	const activeCount = s.files.length - s.excluded.size;
	const healthEntries = Object.entries(s.health?.counts ?? {}).filter(([, count]) => count > 0);
	return (
		<div className="v2-kn-tidy-tab" data-testid="v2-kn-tidy-tab">
			<StreamBar active={s.busy} />
			<TidyToolbar
				busy={s.busy}
				revision={revision}
				categories={s.categories}
				onToggleCategory={s.toggleCategory}
				onHealthCheck={() => void s.runHealthCheck()}
				onGeneratePlan={() => void s.generatePlan()}
			/>
			{s.health && <TidyHealthBanner entries={healthEntries} />}
			{s.error && (
				<p role="alert" className="v2-cap-note">
					{localizeRuntimeMessage(s.error, language)}
				</p>
			)}
			{s.files.length > 0 ? (
				<>
					<div className="v2-kn-tidy-split">
						<TidyFileList
							files={s.files}
							plan={s.plan}
							selectedPath={activeFile?.path ?? null}
							excluded={s.excluded}
							onSelect={s.setSelectedPath}
							onToggleExclude={s.toggleExclude}
						/>
						{activeFile && <DiffPreviewPane {...activeFile} />}
					</div>
					<div className="v2-kn-modal-foot">
						<span className="v2-kn-skel-note">{t("memoryPage.v2.tidy.safeApplyHint")}</span>
						<V2Button
							size="sm"
							variant="primary"
							disabled={s.busy || activeCount <= 0}
							onClick={() => void s.applySelected()}
							data-testid="v2-kn-tidy-apply-btn"
						>
							{t("memoryPage.v2.tidy.applyBtn", { count: activeCount })}
						</V2Button>
					</div>
				</>
			) : (
				<div className="v2-kn-empty">{t("memoryPage.v2.tidy.emptyPlan")}</div>
			)}
		</div>
	);
}
