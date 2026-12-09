import { formatTokenCount } from "../../lib/format";
import { Select, StatusChip } from "../primitives";
import type {
	buildClusterPreview,
	DecisionEngineInfo,
	DeepTidyEngine,
	DeepTidyGoalKey,
	DeepTidyScope,
	estimateVaultScale,
} from "./deep-tidy-helpers";

const formatTokens = (n: number) => formatTokenCount(n, { millions: false });

export interface DeepTidyFormBodyProps {
	isEn: boolean;
	engine: DeepTidyEngine;
	setEngine: (v: DeepTidyEngine) => void;
	scope: DeepTidyScope;
	setScope: (v: DeepTidyScope) => void;
	subdir: string;
	setSubdir: (v: string) => void;
	goals: ReadonlySet<DeepTidyGoalKey>;
	toggleGoal: (key: DeepTidyGoalKey) => void;
	estimate: ReturnType<typeof estimateVaultScale>;
	clusters: ReturnType<typeof buildClusterPreview>;
	decisionEngine: DecisionEngineInfo;
	decisionLoading: boolean;
	showPreview: boolean;
}

function DeepTidyStatsBar({
	isEn,
	estimate,
	decisionEngine,
	decisionLoading,
}: Pick<DeepTidyFormBodyProps, "isEn" | "estimate" | "decisionEngine" | "decisionLoading">) {
	return (
		<div className="v2-kn-deep-stats" data-testid="v2-kn-deep-tidy-stats">
			<span>
				{isEn ? "Notes" : "待整理笔记"}: <strong className="tabular-nums">{estimate.docCount}</strong>
			</span>
			<span>
				{isEn ? "Est. chars" : "估算字数"}:{" "}
				<strong className="tabular-nums">{estimate.totalChars.toLocaleString()}</strong>
			</span>
			<span>
				{isEn ? "Est. tokens" : "估算 Token"}:{" "}
				<strong className="tabular-nums">~{formatTokens(estimate.estimatedTokens)}</strong>
			</span>
			<StatusChip tone={decisionLoading ? "working" : decisionEngine.ready ? "ok" : "idle"}>
				{decisionLoading
					? isEn
						? "Checking decision engine…"
						: "检测决策引擎中…"
					: decisionEngine.chipLabel}
			</StatusChip>
		</div>
	);
}

function DeepTidyEnginePicker({
	isEn,
	engine,
	setEngine,
	decisionEngine,
}: Pick<DeepTidyFormBodyProps, "isEn" | "engine" | "setEngine" | "decisionEngine">) {
	const clusterTitle = isEn
		? `${decisionEngine.shortName} Pre-clustering + Deep Read (Recommended)`
		: `${decisionEngine.shortName} 先行聚类 + 精读重组（推荐）`;
	const clusterDesc = isEn
		? `Uses ${decisionEngine.shortName} to cluster titles/abstracts and flag duplicates first, then dispatches a focused Diff review draft.`
		: `先用${decisionEngine.shortName}对全库标题/摘要做主题分簇与重名去重建议，再一键派发深度整理任务书生成 Diff 审核稿。`;
	return (
		<fieldset className="v2-kn-deep-engines">
			<legend>{isEn ? "Collaborative Engine" : "协同整理引擎"}</legend>
			<label className="v2-kn-deep-card" data-active={engine === "jev-cluster" || undefined}>
				<input
					type="radio"
					name="deep-tidy-engine"
					value="jev-cluster"
					checked={engine === "jev-cluster"}
					onChange={() => setEngine("jev-cluster")}
				/>
				<div>
					<strong>{clusterTitle}</strong>
					<p>{clusterDesc}</p>
				</div>
			</label>
			<label className="v2-kn-deep-card" data-active={engine === "full-read" || undefined}>
				<input
					type="radio"
					name="deep-tidy-engine"
					value="full-read"
					checked={engine === "full-read"}
					onChange={() => setEngine("full-read")}
				/>
				<div>
					<strong>{isEn ? "Full-Vault Deep Read & Reorg" : "全库精读深度重组"}</strong>
					<p>
						{isEn
							? "Select scope and consolidation goals directly and launch a deep-read SOP session."
							: "按范围与整理目标直接发起带明确 SOP 的全库精读重组会话。"}
					</p>
				</div>
			</label>
		</fieldset>
	);
}

function DeepTidyScopeAndGoals({
	isEn,
	scope,
	setScope,
	subdir,
	setSubdir,
	goals,
	toggleGoal,
	subdirs,
}: Pick<
	DeepTidyFormBodyProps,
	"isEn" | "scope" | "setScope" | "subdir" | "setSubdir" | "goals" | "toggleGoal"
> & {
	subdirs: readonly string[];
}) {
	const goalItems = [
		["merge-fragments", isEn ? "Merge fragmented notes on same topic" : "合并同主题碎片"],
		["extract-overview", isEn ? "Extract structured overview headers" : "提炼综述头"],
		["unify-terms", isEn ? "Unify terms & preserve original citations" : "统一术语但保留原文引用"],
	] as const;
	return (
		<>
			<div className="v2-kn-deep-row">
				<div className="v2-kn-deep-label">
					<span>{isEn ? "Scope" : "整理范围"}</span>
					<Select
						size="sm"
						label={isEn ? "Scope" : "整理范围"}
						value={scope}
						options={[
							{ value: "all", label: isEn ? "Entire Vault" : "全库" },
							{ value: "subdir", label: isEn ? "Specific Subdirectory" : "指定子目录" },
						]}
						onChange={(v) => setScope(v as DeepTidyScope)}
					/>
				</div>
				{scope === "subdir" && (
					<input
						type="text"
						className="v2-kn-source-input"
						value={subdir}
						list="v2-kn-deep-subdirs"
						placeholder={isEn ? "e.g. literature/rna-seq" : "例如 literature 或 notes/rnaseq"}
						onChange={(e) => setSubdir(e.target.value)}
					/>
				)}
				<datalist id="v2-kn-deep-subdirs">
					{subdirs.map((d) => (
						<option key={d} value={d} />
					))}
				</datalist>
			</div>
			<div className="v2-kn-deep-goals">
				{goalItems.map(([key, label]) => (
					<label key={key} className="v2-kn-deep-check">
						<input type="checkbox" checked={goals.has(key)} onChange={() => toggleGoal(key)} />
						<span>{label}</span>
					</label>
				))}
			</div>
		</>
	);
}

function DeepTidyClusterPreview({
	isEn,
	clusters,
}: {
	isEn: boolean;
	clusters: ReturnType<typeof buildClusterPreview>;
}) {
	return (
		<div className="v2-kn-deep-preview" data-testid="v2-kn-deep-tidy-preview">
			<div className="v2-kn-deep-preview-head">
				{isEn ? `Preflight Topic Clusters (${clusters.length})` : `预检主题分簇清单（${clusters.length} 组）`}
			</div>
			{clusters.length === 0 ? (
				<p className="v2-kn-faint">{isEn ? "No notes matched this scope." : "当前范围内暂无可分簇笔记。"}</p>
			) : (
				<ul>
					{clusters.map((c) => (
						<li key={c.topic}>
							<strong>{c.topic}</strong>
							<span className="tabular-nums"> ({c.docs.length})</span>
							{c.duplicateRisk && (
								<span className="v2-kn-badge">{isEn ? "Merge candidate" : "建议归并"}</span>
							)}
						</li>
					))}
				</ul>
			)}
		</div>
	);
}

export function DeepTidyFormBody(props: DeepTidyFormBodyProps) {
	return (
		<div className="v2-kn-dialog-body">
			<DeepTidyStatsBar
				isEn={props.isEn}
				estimate={props.estimate}
				decisionEngine={props.decisionEngine}
				decisionLoading={props.decisionLoading}
			/>
			<DeepTidyEnginePicker
				isEn={props.isEn}
				engine={props.engine}
				setEngine={props.setEngine}
				decisionEngine={props.decisionEngine}
			/>
			<DeepTidyScopeAndGoals
				isEn={props.isEn}
				scope={props.scope}
				setScope={props.setScope}
				subdir={props.subdir}
				setSubdir={props.setSubdir}
				goals={props.goals}
				toggleGoal={props.toggleGoal}
				subdirs={props.estimate.subdirs}
			/>
			{props.showPreview && <DeepTidyClusterPreview isEn={props.isEn} clusters={props.clusters} />}
		</div>
	);
}
