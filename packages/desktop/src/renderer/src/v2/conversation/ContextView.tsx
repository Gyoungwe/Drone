import type {
	ContextBreakdown,
	ContextCategoryInfo,
	ContextSegmentInfo,
	ContextSegmentText,
	UIMessage,
} from "@drone/shared";
import { useEffect, useMemo, useState } from "react";
import { getPi } from "../../api";
import { ChevronDownIcon, FileIcon } from "../../components/icons";
import { useContextBreakdown } from "../../hooks/use-context-usage";
import { useT } from "../../i18n";
import { isDraftSessionId, useSessionsStore } from "../../stores/sessions";
import { selectTranscript, useTranscriptStore } from "../../stores/transcript";
import { useUiStore } from "../../stores/ui";
import {
	type ContextBucketId,
	estimateCjkWeightedTokens,
	formatTokens,
	hasCjkText,
	segmentLabel,
	showsKindChip,
	summarizeContextBuckets,
	summarizeSessionBudget,
} from "./context-model";
import "./context-view.css";
import "./phase4-workbench.css";

type T = ReturnType<typeof useT>;

const BUCKET_LABEL_KEYS: Record<ContextBucketId, Parameters<T>[0]> = {
	system: "message.v2.phase4.context.bucketSystem",
	tools: "message.v2.phase4.context.bucketTools",
	skills: "message.v2.phase4.context.bucketSkills",
	mcp: "message.v2.phase4.context.bucketMcp",
	memory: "message.v2.phase4.context.bucketMemory",
	history: "message.v2.phase4.context.bucketHistory",
};

/** 一段原文：展开时才向宿主取（已脱敏）；含 CJK 中文时附带加权 token 修正估算。 */
function SegmentText({ sessionId, segmentId }: { sessionId: string; segmentId: string }) {
	const t = useT();
	const [state, setState] = useState<ContextSegmentText | "error" | null>(null);
	useEffect(() => {
		let live = true;
		getPi()
			.getContextSegment(sessionId, segmentId)
			.then(
				(value) => live && setState(value),
				() => live && setState("error"),
			);
		return () => {
			live = false;
		};
	}, [sessionId, segmentId]);
	if (state === null) return <p className="v2-ctx-note">{t("message.v2.panel.ctx.loading")}</p>;
	if (state === "error") return <p className="v2-ctx-note">{t("message.v2.panel.ctx.segmentFailed")}</p>;
	if (state.withheld) return <p className="v2-ctx-note">{t("message.v2.panel.ctx.withheld")}</p>;
	const pictures = state.images.map((image, i) => ({
		key: `${segmentId}:${i}`,
		src: `data:${image.mimeType};base64,${image.data}`,
	}));
	const cjkTokens = state.text && hasCjkText(state.text) ? estimateCjkWeightedTokens(state.text) : null;
	return (
		<div className="v2-ctx-text" data-testid="v2-ctx-text">
			{cjkTokens !== null && (
				<p className="v2-ctx-note" data-testid="v2-ctx-cjk-estimate">
					{t("message.v2.phase4.context.cjkEstimate", { tokens: formatTokens(cjkTokens) })}
				</p>
			)}
			{state.truncated && <p className="v2-ctx-note">{t("message.v2.panel.ctx.truncated")}</p>}
			{state.text && <pre>{state.text}</pre>}
			{pictures.map((picture) => (
				<img key={picture.key} src={picture.src} alt="" />
			))}
		</div>
	);
}

function SegmentRow({ sessionId, segment }: { sessionId: string; segment: ContextSegmentInfo }) {
	const t = useT();
	const [open, setOpen] = useState(false);
	const openFile = () =>
		useUiStore.getState().openResourcePreview({ href: segment.label, label: segment.label });
	return (
		<li className="v2-ctx-seg">
			<div className="v2-ctx-seg-head">
				<button type="button" className="v2-ctx-seg-row" aria-expanded={open} onClick={() => setOpen(!open)}>
					{showsKindChip(segment.kind) && (
						<span className="v2-ctx-kind">{t(`message.v2.panel.ctx.kind.${segment.kind}`)}</span>
					)}
					<span className="v2-ctx-seg-label" title={segment.label}>
						{segmentLabel(segment, t)}
					</span>
					<span className="v2-ctx-num">{formatTokens(segment.tokens)}</span>
				</button>
				{segment.kind === "file" && (
					<button
						type="button"
						className="v2-ctx-open"
						onClick={openFile}
						title={segment.label}
						aria-label={segment.label}
					>
						<FileIcon size={12} />
					</button>
				)}
			</div>
			{open && <SegmentText sessionId={sessionId} segmentId={segment.id} />}
		</li>
	);
}

function CategoryRow({ sessionId, category, t }: { sessionId: string; category: ContextCategoryInfo; t: T }) {
	const [open, setOpen] = useState(false);
	const expandable = category.segments.length > 0;
	const head = (
		<>
			<span className={`v2-ctx-swatch tone-${category.id}`} aria-hidden="true" />
			<span className="v2-ctx-name">{t(`message.v2.panel.ctx.cat.${category.id}`)}</span>
			<span className="v2-ctx-num">{formatTokens(category.tokens)}</span>
			<span className="v2-ctx-pct">{category.percent.toFixed(1)}%</span>
			{expandable && <ChevronDownIcon size={12} className={open ? "" : "-rotate-90"} />}
		</>
	);
	return (
		<li className="v2-ctx-cat" data-category={category.id}>
			{expandable ? (
				<button type="button" className="v2-ctx-row" aria-expanded={open} onClick={() => setOpen(!open)}>
					{head}
				</button>
			) : (
				<div className="v2-ctx-row">{head}</div>
			)}
			{open && (
				<ul className="v2-ctx-segs">
					{category.omitted && (
						<li className="v2-ctx-note">
							{t("message.v2.panel.ctx.omitted", {
								count: category.omitted.count,
								tokens: formatTokens(category.omitted.tokens),
							})}
						</li>
					)}
					{category.segments.map((segment) => (
						<SegmentRow key={segment.id} sessionId={sessionId} segment={segment} />
					))}
				</ul>
			)}
		</li>
	);
}

/** 六大核心占比速览（系统契约 / 常驻工具 / 激活技能 / MCP / 长期记忆 / 对话历史）。 */
function ContextBucketsSummary({ breakdown, t }: { breakdown: ContextBreakdown; t: T }) {
	const buckets = useMemo(() => summarizeContextBuckets(breakdown), [breakdown]);
	return (
		<section
			className="v2-ctx-buckets"
			data-testid="v2-ctx-buckets"
			aria-label={t("message.v2.phase4.context.bucketsLabel")}
		>
			{buckets.map((bucket) => (
				<div key={bucket.id} className="v2-ctx-bucket-item" data-bucket={bucket.id}>
					<span>{t(BUCKET_LABEL_KEYS[bucket.id])}</span>
					<span className="v2-ctx-num">{bucket.percent.toFixed(1)}%</span>
				</div>
			))}
		</section>
	);
}

/** 课题累计花费进度与护栏状态行（<$15 正常 / ≥$15 提醒 / ≥$50 暂停保护）。 */
function BudgetGuardrailRow({ messages, t }: { messages: readonly UIMessage[]; t: T }) {
	const budget = useMemo(() => summarizeSessionBudget(messages), [messages]);
	const statusLabel =
		budget.level === "paused"
			? t("message.v2.phase4.context.budgetPaused")
			: budget.level === "warn"
				? t("message.v2.phase4.context.budgetWarn")
				: t("message.v2.phase4.context.budgetNormal");
	return (
		<div
			className={`v2-budget-bar is-${budget.level}`}
			data-testid="v2-budget-guardrail"
			data-level={budget.level}
		>
			<div className="v2-budget-head">
				<span>
					{t("message.v2.phase4.context.budgetLabel")} ${budget.totalCost.toFixed(2)} / $
					{budget.pauseThreshold.toFixed(0)}
				</span>
				<span className="v2-budget-badge">{statusLabel}</span>
			</div>
			<meter
				className="v2-budget-meter"
				min={0}
				max={budget.pauseThreshold}
				low={budget.warnThreshold}
				high={budget.pauseThreshold}
				optimum={0}
				value={Math.min(budget.pauseThreshold, budget.totalCost)}
				aria-label={t("message.v2.phase4.context.budgetLabel")}
			/>
			{budget.level === "warn" && (
				<p className="v2-budget-hint">{t("message.v2.phase4.context.budgetHintWarn")}</p>
			)}
			{budget.level === "paused" && (
				<p className="v2-budget-hint" role="alert">
					{t("message.v2.phase4.context.budgetHintPaused")}
				</p>
			)}
		</div>
	);
}

/** 总量条：已用 / 窗口 + 分段色条（每类一段，空闲留白）+ 估算说明与压缩按钮。 */
function ContextMeter({ breakdown, sessionId, t }: { breakdown: ContextBreakdown; sessionId: string; t: T }) {
	const compacting = useTranscriptStore((s) => selectTranscript(s, sessionId).compacting);
	const busy = useTranscriptStore((s) => selectTranscript(s, sessionId).agentActive);
	const { usedTokens, contextWindow } = breakdown;
	const pct = contextWindow ? (usedTokens / contextWindow) * 100 : null;
	return (
		<div className="v2-ctx-meter" data-testid="v2-ctx-meter">
			<div className="v2-ctx-meter-head">
				<span>
					{contextWindow
						? t("message.v2.panel.ctx.used", {
								used: formatTokens(usedTokens),
								window: formatTokens(contextWindow),
							})
						: t("message.v2.panel.ctx.usedNoWindow", { used: formatTokens(usedTokens) })}
				</span>
				{pct !== null && <span className="v2-ctx-num">{pct.toFixed(1)}%</span>}
			</div>
			<div className="v2-ctx-bar" aria-hidden="true">
				{breakdown.categories
					.filter((c) => c.id !== "free" && c.percent > 0)
					.map((c) => (
						<span key={c.id} className={`tone-${c.id}`} style={{ width: `${c.percent}%` }} />
					))}
			</div>
			<div className="v2-ctx-meter-foot">
				<span>
					{pct !== null && pct >= 85
						? t("message.v2.panel.ctx.high")
						: t(breakdown.calibrated ? "message.v2.panel.ctx.calibrated" : "message.v2.panel.ctx.estimated")}
				</span>
				<button
					type="button"
					className="v2-follow"
					disabled={busy || compacting}
					onClick={() => void getPi().compact(sessionId)}
				>
					{t(compacting ? "message.v2.panel.ctx.compacting" : "message.v2.panel.ctx.compact")}
				</button>
			</div>
		</div>
	);
}

/** 右侧栏「上下文」页：总量条 + 六项占比 + 课题预算护栏 + 完整分项列表（支持按需展开原文）。 */
export function ContextView() {
	const t = useT();
	const sessionId = useSessionsStore((s) => s.activeSessionId);
	const breakdown = useContextBreakdown(sessionId);
	const messages = useTranscriptStore((s) => selectTranscript(s, sessionId).messages);
	if (!sessionId || isDraftSessionId(sessionId))
		return <p className="v2-sync-empty">{t("message.v2.panel.ctx.empty")}</p>;
	if (!breakdown) return <p className="v2-sync-empty">{t("message.v2.panel.ctx.loading")}</p>;
	return (
		<div className="v2-ctx" data-testid="v2-ctx">
			<ContextMeter breakdown={breakdown} sessionId={sessionId} t={t} />
			<ContextBucketsSummary breakdown={breakdown} t={t} />
			<BudgetGuardrailRow messages={messages} t={t} />
			<ul className="v2-ctx-list" data-testid="v2-ctx-list">
				{breakdown.categories.map((category) => (
					<CategoryRow key={category.id} sessionId={sessionId} category={category} t={t} />
				))}
			</ul>
		</div>
	);
}
