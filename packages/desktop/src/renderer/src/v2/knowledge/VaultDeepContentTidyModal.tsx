import type { DecisionModelSettings } from "@drone/shared";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { getPi } from "../../api";
import { useI18nStore } from "../../i18n";
import { pushToast } from "../../stores/toasts";
import { startBotSession } from "../bot-session";
import {
	buildClusterPreview,
	buildDeepTidyPrompt,
	type DeepTidyEngine,
	type DeepTidyGoalKey,
	type DeepTidyScope,
	estimateVaultScale,
} from "./deep-tidy-helpers";
import type { KbDocument } from "./types";

export interface VaultDeepContentTidyModalProps {
	docs: readonly KbDocument[];
	cwd: string | null;
	onClose: () => void;
}

const DEFAULT_GOALS: DeepTidyGoalKey[] = ["merge-fragments", "extract-overview", "unify-terms"];

const formatTokens = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));

function useJevSettings() {
	const [jev, setJev] = useState<DecisionModelSettings | null>(null);
	const [jevLoading, setJevLoading] = useState(true);
	useEffect(() => {
		let live = true;
		const pi = getPi() as Partial<ReturnType<typeof getPi>> & {
			getJevSettings?: () => Promise<DecisionModelSettings>;
		};
		const loader = pi.getDecisionModelSettings ?? pi.getJevSettings;
		if (typeof loader !== "function") return setJevLoading(false);
		void loader()
			.then((res) => live && setJev(res))
			.catch(() => live && setJev(null))
			.finally(() => live && setJevLoading(false));
		return () => {
			live = false;
		};
	}, []);
	return { jev, jevLoading };
}

function DeepTidyFormBody(props: {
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
	jevReady: boolean;
	jevLoading: boolean;
	jevModelLabel: string;
	showPreview: boolean;
}) {
	const { isEn, estimate, clusters } = props;
	return (
		<div className="v2-kn-dialog-body">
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
				<span className="v2-kn-jev-pill" data-ready={props.jevReady || undefined}>
					{props.jevLoading
						? isEn
							? "Checking Jev…"
							: "检测 Jev 中…"
						: props.jevReady
							? `Jev ${props.jevModelLabel}`
							: isEn
								? "Jev not configured"
								: "Jev 未配置"}
				</span>
			</div>
			<fieldset className="v2-kn-deep-engines">
				<legend>{isEn ? "Collaborative Engine" : "协同整理引擎"}</legend>
				<label className="v2-kn-deep-card" data-active={props.engine === "jev-cluster" || undefined}>
					<input
						type="radio"
						name="deep-tidy-engine"
						value="jev-cluster"
						checked={props.engine === "jev-cluster"}
						onChange={() => props.setEngine("jev-cluster")}
					/>
					<div>
						<strong>
							{isEn ? "Jev Pre-clustering + Deep Read (Recommended)" : "Jev 先行聚类 + 精读重组（推荐）"}
						</strong>
						<p>
							{isEn
								? "Uses low-latency Jev to cluster titles/abstracts and flag duplicates first, then dispatches a focused Diff review draft."
								: "先用低延迟 Jev 决策模型对全库标题/摘要做主题分簇与重名去重建议，再一键派发深度整理任务书生成 Diff 审核稿。"}
						</p>
					</div>
				</label>
				<label className="v2-kn-deep-card" data-active={props.engine === "full-read" || undefined}>
					<input
						type="radio"
						name="deep-tidy-engine"
						value="full-read"
						checked={props.engine === "full-read"}
						onChange={() => props.setEngine("full-read")}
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
			<div className="v2-kn-deep-row">
				<label className="v2-kn-deep-label">
					<span>{isEn ? "Scope" : "整理范围"}</span>
					<select
						className="v2-kn-source-select"
						value={props.scope}
						onChange={(e) => props.setScope(e.target.value as DeepTidyScope)}
					>
						<option value="all">{isEn ? "Entire Vault" : "全库"}</option>
						<option value="subdir">{isEn ? "Specific Subdirectory" : "指定子目录"}</option>
					</select>
				</label>
				{props.scope === "subdir" && (
					<input
						type="text"
						className="v2-kn-source-input"
						value={props.subdir}
						list="v2-kn-deep-subdirs"
						placeholder={isEn ? "e.g. literature/rna-seq" : "例如 literature 或 notes/rnaseq"}
						onChange={(e) => props.setSubdir(e.target.value)}
					/>
				)}
				<datalist id="v2-kn-deep-subdirs">
					{estimate.subdirs.map((d) => (
						<option key={d} value={d} />
					))}
				</datalist>
			</div>
			<div className="v2-kn-deep-goals">
				{(
					[
						["merge-fragments", isEn ? "Merge fragmented notes on same topic" : "合并同主题碎片"],
						["extract-overview", isEn ? "Extract structured overview headers" : "提炼综述头"],
						["unify-terms", isEn ? "Unify terms & preserve original citations" : "统一术语但保留原文引用"],
					] as const
				).map(([key, label]) => (
					<label key={key} className="v2-kn-deep-check">
						<input type="checkbox" checked={props.goals.has(key)} onChange={() => props.toggleGoal(key)} />
						<span>{label}</span>
					</label>
				))}
			</div>
			{props.showPreview && <DeepTidyClusterPreview isEn={isEn} clusters={clusters} />}
		</div>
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

function DeepTidyDialogFooter(props: {
	isEn: boolean;
	showPreview: boolean;
	busy: boolean;
	canSubmit: boolean;
	onTogglePreview: () => void;
	onClose: () => void;
	onDispatch: () => void;
}) {
	return (
		<div className="v2-kn-dialog-foot">
			<button
				type="button"
				className="v2-cap-btn is-small"
				onClick={props.onTogglePreview}
				data-testid="v2-kn-deep-tidy-preview-btn"
			>
				{props.showPreview
					? props.isEn
						? "Hide Preflight"
						: "收起预检清单"
					: props.isEn
						? "Run Preflight Clusters"
						: "生成分簇预检"}
			</button>
			<div className="v2-kn-dialog-actions">
				<button type="button" className="v2-cap-btn is-small" onClick={props.onClose}>
					{props.isEn ? "Cancel" : "取消"}
				</button>
				<button
					type="button"
					className="v2-cap-btn is-small is-primary"
					disabled={props.busy || !props.canSubmit}
					onClick={props.onDispatch}
					data-testid="v2-kn-deep-tidy-submit"
				>
					{props.busy
						? props.isEn
							? "Dispatching…"
							: "正在派发…"
						: props.isEn
							? "Start Deep Consolidation"
							: "派发深度整理任务"}
				</button>
			</div>
		</div>
	);
}

function useDeepTidyState(
	docs: VaultDeepContentTidyModalProps["docs"],
	cwd: string | null,
	isEn: boolean,
	onClose: () => void,
) {
	const [engine, setEngine] = useState<DeepTidyEngine>("jev-cluster");
	const [scope, setScope] = useState<DeepTidyScope>("all");
	const [subdir, setSubdir] = useState("");
	const [goals, setGoals] = useState<ReadonlySet<DeepTidyGoalKey>>(() => new Set(DEFAULT_GOALS));
	const { jev, jevLoading } = useJevSettings();
	const [showPreview, setShowPreview] = useState(false);
	const [busy, setBusy] = useState(false);

	const scopedDocs = useMemo(() => {
		const prefix = subdir.trim().replaceAll(/^\/+|\/+$/gu, "");
		if (scope !== "subdir" || !prefix) return docs;
		return docs.filter((d) => d.id.startsWith(`${prefix}/`) || d.title.includes(prefix));
	}, [docs, scope, subdir]);
	const estimate = useMemo(() => estimateVaultScale(scopedDocs), [scopedDocs]);
	const clusters = useMemo(() => buildClusterPreview(scopedDocs), [scopedDocs]);
	const jevReady = Boolean(jev?.enabled && jev?.apiKeySet);
	const jevModelLabel = jev?.resolvedModel ?? jev?.selectedModel ?? "jev-latest";
	const toggleGoal = (key: DeepTidyGoalKey) =>
		setGoals((prev) => {
			const next = new Set(prev);
			next.has(key) ? next.delete(key) : next.add(key);
			return next;
		});
	const dispatchTidy = async () => {
		if (busy || goals.size === 0) return;
		setBusy(true);
		try {
			const prompt = buildDeepTidyPrompt({
				engine,
				scope,
				subdir,
				goals,
				estimate,
				clusters,
				jevModel: jevReady ? jevModelLabel : undefined,
				isEn,
			});
			const sessionId = await startBotSession("knowledge", cwd);
			if (sessionId) {
				await getPi().prompt(sessionId, prompt);
				onClose();
			}
		} catch (e) {
			pushToast("error", "memoryPage.errors.unknown", e instanceof Error ? e.message : String(e));
		} finally {
			setBusy(false);
		}
	};
	return {
		engine,
		setEngine,
		scope,
		setScope,
		subdir,
		setSubdir,
		goals,
		toggleGoal,
		estimate,
		clusters,
		jevReady,
		jevLoading,
		jevModelLabel,
		showPreview,
		setShowPreview,
		busy,
		dispatchTidy,
	};
}

/** 原生 <dialog closedby="any"> 深度内容整理弹窗：评估 Token 规模、Jev 聚类预检与 SOP 派发。 */
export function VaultDeepContentTidyModal({ docs, cwd, onClose }: VaultDeepContentTidyModalProps) {
	const isEn = useI18nStore((s) => s.language === "en");
	const titleId = useId();
	const dialogRef = useRef<HTMLDialogElement | null>(null);
	const s = useDeepTidyState(docs, cwd, isEn, onClose);
	useEffect(() => {
		const el = dialogRef.current;
		if (el && !el.open && typeof el.showModal === "function") el.showModal();
	}, []);
	return (
		<dialog
			ref={dialogRef}
			closedby={s.busy ? "none" : "any"}
			aria-labelledby={titleId}
			className="v2-kn-native-dialog"
			data-testid="v2-kn-deep-tidy-modal"
			onClose={() => !s.busy && onClose()}
		>
			<div className="v2-kn-dialog-head">
				<div>
					<h2 id={titleId} className="v2-kn-dialog-title">
						{isEn ? "Deep Content Consolidation" : "深度内容整理（精读重组）"}
					</h2>
					<p className="v2-kn-dialog-sub">
						{isEn
							? "Deep-reads full note bodies to merge fragmented topics, deduplicate notes, and draft structured chapters (consumes significant model tokens)."
							: "深度内容整理会逐篇通读正文以识别重复笔记、合并碎片主题并提炼结构化章节（将消耗较多模型 Token）。"}
					</p>
				</div>
				<button
					type="button"
					className="v2-cap-btn is-small"
					onClick={onClose}
					aria-label={isEn ? "Close" : "关闭"}
				>
					×
				</button>
			</div>
			<DeepTidyFormBody
				isEn={isEn}
				engine={s.engine}
				setEngine={s.setEngine}
				scope={s.scope}
				setScope={s.setScope}
				subdir={s.subdir}
				setSubdir={s.setSubdir}
				goals={s.goals}
				toggleGoal={s.toggleGoal}
				estimate={s.estimate}
				clusters={s.clusters}
				jevReady={s.jevReady}
				jevLoading={s.jevLoading}
				jevModelLabel={s.jevModelLabel}
				showPreview={s.showPreview}
			/>
			<DeepTidyDialogFooter
				isEn={isEn}
				showPreview={s.showPreview}
				busy={s.busy}
				canSubmit={s.goals.size > 0}
				onTogglePreview={() => s.setShowPreview((v) => !v)}
				onClose={onClose}
				onDispatch={() => void s.dispatchTidy()}
			/>
		</dialog>
	);
}
