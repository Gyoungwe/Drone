import type {
	ContextBreakdown,
	ContextCategoryInfo,
	ContextSegmentInfo,
	ContextSegmentText,
} from "@drone/shared";
import { useEffect, useState } from "react";
import { getPi } from "../../api";
import { ChevronDownIcon, FileIcon } from "../../components/icons";
import { useContextBreakdown } from "../../hooks/use-context-usage";
import { useT } from "../../i18n";
import { isDraftSessionId, useSessionsStore } from "../../stores/sessions";
import { selectTranscript, useTranscriptStore } from "../../stores/transcript";
import { useUiStore } from "../../stores/ui";
import { formatTokens, segmentLabel, showsKindChip } from "./context-model";
import "./context-view.css";

type T = ReturnType<typeof useT>;

/** 一段原文：展开时才向宿主取（已脱敏）；不受信任项目的记忆只给一句说明。 */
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
	return (
		<div className="v2-ctx-text" data-testid="v2-ctx-text">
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

/** 总量条：已用 / 窗口 + 分段色条（每类一段，空闲留白）+ 估算说明与压缩按钮。接替旧界面的 ContextUsageMeter。 */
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

/** 记忆注入独立样式块：从普通上下文分项中剥离，便于识别项目/全局记忆占用与按需查看原文。 */
function MemoryContextBlock({
	sessionId,
	category,
	t,
}: {
	sessionId: string;
	category: ContextCategoryInfo;
	t: T;
}) {
	const [open, setOpen] = useState(false);
	const expandable = category.segments.length > 0;
	const head = (
		<>
			<span className="v2-ctx-memory-badge">{t("message.v2.panel.ctx.kind.memory")}</span>
			<span className="v2-ctx-name">{t("message.v2.panel.ctx.cat.memory")}</span>
			<span className="v2-ctx-num">{formatTokens(category.tokens)}</span>
			<span className="v2-ctx-pct">{category.percent.toFixed(1)}%</span>
			{expandable && <ChevronDownIcon size={12} className={open ? "" : "-rotate-90"} />}
		</>
	);
	return (
		<section className="v2-ctx-memory" data-testid="v2-ctx-memory" data-category="memory">
			{expandable ? (
				<button
					type="button"
					className="v2-ctx-memory-head"
					aria-expanded={open}
					onClick={() => setOpen(!open)}
				>
					{head}
				</button>
			) : (
				<div className="v2-ctx-memory-head">{head}</div>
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
		</section>
	);
}

/**
 * 右侧栏「上下文」页（T734）：顶部总量条，记忆注入剥离为独立样式块，下面按类别列出其余分项（token 数与占比），
 * 点开一类看各段，再点开一段看原文（按需向宿主取、已脱敏，只在本机显示）。
 * 在 7 种上下文刷新事件之后重读，不轮询。
 */
export function ContextView() {
	const t = useT();
	const sessionId = useSessionsStore((s) => s.activeSessionId);
	const breakdown = useContextBreakdown(sessionId);
	if (!sessionId || isDraftSessionId(sessionId))
		return <p className="v2-sync-empty">{t("message.v2.panel.ctx.empty")}</p>;
	if (!breakdown) return <p className="v2-sync-empty">{t("message.v2.panel.ctx.loading")}</p>;
	const memoryCategory = breakdown.categories.find((category) => category.id === "memory");
	const regularCategories = breakdown.categories.filter((category) => category.id !== "memory");
	return (
		<div className="v2-ctx" data-testid="v2-ctx">
			<ContextMeter breakdown={breakdown} sessionId={sessionId} t={t} />
			{memoryCategory && <MemoryContextBlock sessionId={sessionId} category={memoryCategory} t={t} />}
			<ul className="v2-ctx-list" data-testid="v2-ctx-list">
				{regularCategories.map((category) => (
					<CategoryRow key={category.id} sessionId={sessionId} category={category} t={t} />
				))}
			</ul>
		</div>
	);
}
