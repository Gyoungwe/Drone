import type {
	KnowledgeModeBCanvasDiffView,
	KnowledgeModeBDataviewRewriteView,
	KnowledgeModeBManualReviewView,
	KnowledgeModeBPlanView,
} from "@drone/shared";
import { useT } from "../../i18n";
import { CountBadge, Fold, MetaTag, StatusChip, V2Button } from "../primitives";

export interface ModeBPreviewTableProps {
	plan: KnowledgeModeBPlanView;
	slugDrafts: Record<string, string>;
	slugDirty: boolean;
	busy: boolean;
	applied?: boolean;
	canvasDiffs: readonly KnowledgeModeBCanvasDiffView[];
	dataviewRewrites: readonly KnowledgeModeBDataviewRewriteView[];
	manualReviewItems: readonly KnowledgeModeBManualReviewView[];
	onSlugChange: (rawName: string, nextSlug: string) => void;
	onReplan: () => void;
}

function ModeBStatsGrid({ plan }: { plan: KnowledgeModeBPlanView }) {
	const t = useT();
	const mdCount = plan.items.filter((i) => !i.excluded && i.kind === "markdown").length;
	const canvasCount = plan.items.filter((i) => !i.excluded && i.kind === "canvas").length;
	const attachCount = plan.items.filter((i) => !i.excluded && i.kind === "attachment").length;
	const skipped = plan.skippedSummary;
	const cards = [
		[t("memoryPage.v2.modeB.statMarkdown"), mdCount],
		[t("memoryPage.v2.modeB.statCanvas"), canvasCount],
		[t("memoryPage.v2.modeB.statAttachments"), attachCount],
		[t("memoryPage.v2.modeB.statComputeRuns"), plan.computeRuns.length],
		[t("memoryPage.v2.modeB.statExternalSources"), plan.externalSources.length],
		[
			t("memoryPage.v2.modeB.statSkipped"),
			skipped.computeDirs +
				skipped.externalToolDirs +
				skipped.nonWhitelistedFiles +
				skipped.oversizedTables +
				skipped.oversizedPdfs,
		],
	] as const;

	return (
		<div className="v2-kn-modeb-stats" data-testid="v2-kn-modeb-stats">
			{cards.map(([label, val]) => (
				<div key={label} className="v2-kn-modeb-stat">
					<span className="v2-kn-modeb-stat-label">{label}</span>
					<strong className="v2-kn-modeb-stat-val">{val}</strong>
				</div>
			))}
		</div>
	);
}

function ProjectSlugEditor({
	plan,
	slugDrafts,
	slugDirty,
	busy,
	onSlugChange,
	onReplan,
}: Pick<ModeBPreviewTableProps, "plan" | "slugDrafts" | "slugDirty" | "busy" | "onSlugChange" | "onReplan">) {
	const t = useT();
	const rows = Object.entries(plan.projectSlugs);
	if (rows.length === 0) return null;

	return (
		<div className="v2-kn-modeb" data-testid="v2-kn-modeb-slugs">
			<div className="v2-kn-modeb-actions">
				<span className="v2-kn-modeb-label">{t("memoryPage.v2.modeB.slugTableTitle")}</span>
				{slugDirty && (
					<V2Button
						size="sm"
						variant="primary"
						disabled={busy}
						onClick={onReplan}
						data-testid="v2-kn-modeb-replan-btn"
					>
						{t("memoryPage.v2.modeB.replanWithSlugsBtn")}
					</V2Button>
				)}
			</div>
			<section aria-label={t("memoryPage.v2.modeB.slugTableTitle")} className="v2-kn-modeb-table-wrap">
				<table className="v2-kn-modeb-table">
					<thead>
						<tr>
							<th>{t("memoryPage.v2.modeB.colSourceProject")}</th>
							<th>{t("memoryPage.v2.modeB.colSlug")}</th>
							<th>{t("memoryPage.v2.modeB.colTargetDir")}</th>
						</tr>
					</thead>
					<tbody>
						{rows.map(([rawName, initialSlug]) => {
							const slug = slugDrafts[rawName] ?? initialSlug;
							const displayName = plan.projectDisplayNames[initialSlug] ?? rawName;
							return (
								<tr key={rawName}>
									<td>{displayName}</td>
									<td>
										<input
											type="text"
											className="v2-kn-modeb-input v2-kn-mono"
											aria-label={t("memoryPage.v2.modeB.slugInputAria", { name: displayName })}
											value={slug}
											disabled={busy}
											onChange={(e) => onSlugChange(rawName, e.target.value)}
											data-testid={`v2-kn-modeb-slug-${rawName}`}
										/>
									</td>
									<td className="v2-kn-mono">{`Projects/${slug || initialSlug}/`}</td>
								</tr>
							);
						})}
					</tbody>
				</table>
			</section>
		</div>
	);
}

function CanvasRelinkFold({
	plan,
	applied,
	canvasDiffs,
}: {
	plan: KnowledgeModeBPlanView;
	applied: boolean;
	canvasDiffs: readonly KnowledgeModeBCanvasDiffView[];
}) {
	const t = useT();
	const plannedCanvases =
		canvasDiffs.length === 0 && !applied
			? plan.items.filter((item) => !item.excluded && item.kind === "canvas")
			: [];
	const totalCount = canvasDiffs.length > 0 ? canvasDiffs.length : plannedCanvases.length;

	return (
		<Fold
			summary={t("memoryPage.v2.modeB.canvasFoldTitle")}
			trailing={<CountBadge count={totalCount} />}
			defaultOpen={totalCount > 0}
			testId="v2-kn-modeb-canvas-fold"
		>
			{totalCount === 0 ? (
				<span className="v2-kn-modeb-hint">{t("memoryPage.v2.modeB.canvasEmpty")}</span>
			) : canvasDiffs.length > 0 ? (
				<ul className="v2-kn-modeb-list">
					{canvasDiffs.map((c) => {
						const relinked = c.stats?.relinked ?? 0;
						const external = c.stats?.externalLink ?? 0;
						const dangling = c.stats?.unresolved ?? 0;
						return (
							<li key={c.path} className="v2-kn-modeb-item">
								<div className="v2-kn-modeb-item-head">
									<span className="v2-kn-mono">{c.path}</span>
									<StatusChip tone={c.parseError || dangling > 0 ? "warn" : "ok"}>
										{c.parseError ?? t("memoryPage.v2.modeB.canvasStats", { relinked, external, dangling })}
									</StatusChip>
								</div>
								{c.diff && <pre className="v2-kn-modeb-code">{c.diff}</pre>}
							</li>
						);
					})}
				</ul>
			) : (
				<ul className="v2-kn-modeb-list">
					{plannedCanvases.map((item) => (
						<li key={item.sourceRelPath} className="v2-kn-modeb-item">
							<div className="v2-kn-modeb-item-head">
								<span className="v2-kn-mono">{item.sourceRelPath}</span>
								<StatusChip tone="idle">{t("memoryPage.v2.modeB.canvasQueued")}</StatusChip>
							</div>
						</li>
					))}
				</ul>
			)}
		</Fold>
	);
}

function DataviewRewriteFold({
	applied,
	dataviewRewrites,
}: {
	applied: boolean;
	dataviewRewrites: readonly KnowledgeModeBDataviewRewriteView[];
}) {
	const t = useT();
	const emptyKey = applied ? "memoryPage.v2.modeB.dataviewEmpty" : "memoryPage.v2.modeB.dataviewPendingApply";
	return (
		<Fold
			summary={t("memoryPage.v2.modeB.dataviewFoldTitle")}
			trailing={<CountBadge count={dataviewRewrites.length} />}
			defaultOpen={dataviewRewrites.some((r) => r.needsReview)}
			testId="v2-kn-modeb-dataview-fold"
		>
			{dataviewRewrites.length === 0 ? (
				<span className="v2-kn-modeb-hint">{t(emptyKey)}</span>
			) : (
				<ul className="v2-kn-modeb-list">
					{dataviewRewrites.map((rw) => (
						<li key={`${rw.path}:${rw.line}:${rw.oldPath}:${rw.replacement}`} className="v2-kn-modeb-item">
							<div className="v2-kn-modeb-item-head">
								<span className="v2-kn-mono">{`${rw.path}:${rw.line}`}</span>
								<div className="v2-kn-row">
									{rw.kind && <MetaTag>{rw.kind}</MetaTag>}
									{rw.needsReview && (
										<StatusChip tone="warn">{t("memoryPage.v2.modeB.needsReviewTag")}</StatusChip>
									)}
								</div>
							</div>
							{(rw.oldPath || rw.replacement) && (
								<div className="v2-kn-modeb-code">
									{rw.oldPath} → {rw.replacement}
								</div>
							)}
						</li>
					))}
				</ul>
			)}
		</Fold>
	);
}

function ManualReviewFold({
	applied,
	manualReviewItems,
}: {
	applied: boolean;
	manualReviewItems: readonly KnowledgeModeBManualReviewView[];
}) {
	const t = useT();
	const emptyKey = applied ? "memoryPage.v2.modeB.manualEmpty" : "memoryPage.v2.modeB.manualPendingApply";
	return (
		<Fold
			summary={t("memoryPage.v2.modeB.manualFoldTitle")}
			trailing={<CountBadge count={manualReviewItems.length} />}
			defaultOpen={manualReviewItems.length > 0}
			testId="v2-kn-modeb-manual-fold"
		>
			{manualReviewItems.length === 0 ? (
				<span className="v2-kn-modeb-hint">{t(emptyKey)}</span>
			) : (
				<ul className="v2-kn-modeb-list">
					{manualReviewItems.map((item) => (
						<li key={`${item.path}:${item.line}:${item.kind}:${item.snippet}`} className="v2-kn-modeb-item">
							<div className="v2-kn-modeb-item-head">
								<span className="v2-kn-mono">{`${item.path}:${item.line}`}</span>
								{item.kind && <MetaTag tone="warn">{item.kind}</MetaTag>}
							</div>
							{item.snippet && <code className="v2-kn-modeb-code">{item.snippet}</code>}
							{item.oldPaths && item.oldPaths.length > 0 && (
								<span className="v2-kn-modeb-hint">
									{t("memoryPage.v2.modeB.manualOldPaths", { paths: item.oldPaths.join(", ") })}
								</span>
							)}
							{item.suggestion && (
								<span className="v2-kn-modeb-hint">
									{t("memoryPage.v2.modeB.manualSuggestion", { suggestion: item.suggestion })}
								</span>
							)}
						</li>
					))}
				</ul>
			)}
		</Fold>
	);
}

/** 模式 B Dry-run 预览总览、中文课题 Slug 编辑表、Canvas/Dataview Diff 与人工复核清单。 */
export function ModeBPreviewTable(props: ModeBPreviewTableProps) {
	const applied = Boolean(props.applied);
	return (
		<div className="v2-kn-modeb" data-testid="v2-kn-modeb-preview">
			<ModeBStatsGrid plan={props.plan} />
			<ProjectSlugEditor
				plan={props.plan}
				slugDrafts={props.slugDrafts}
				slugDirty={props.slugDirty}
				busy={props.busy}
				onSlugChange={props.onSlugChange}
				onReplan={props.onReplan}
			/>
			<CanvasRelinkFold plan={props.plan} applied={applied} canvasDiffs={props.canvasDiffs} />
			<DataviewRewriteFold applied={applied} dataviewRewrites={props.dataviewRewrites} />
			<ManualReviewFold applied={applied} manualReviewItems={props.manualReviewItems} />
		</div>
	);
}
