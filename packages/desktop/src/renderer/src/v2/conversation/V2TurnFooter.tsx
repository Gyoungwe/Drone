import { deriveAverageOutputRate, type TurnTiming, type UsageDisplayTotal } from "@drone/shared";
import { useEffect, useRef, useState } from "react";
import { useContextUsage } from "../../hooks/use-context-usage";
import { useT } from "../../i18n";
import { formatDuration } from "../../lib/format";
import { useSessionsStore } from "../../stores/sessions";
import { V2Button } from "../primitives";
import { formatTokens } from "./context-model";
import "./phase4-workbench.css";

export type TurnFooterMetricMode = "summary" | "io" | "speed";

const METRIC_MODE_STORAGE_KEY = "drone.v2.turnFooter.metricMode";
const METRIC_MODE_SYNC_EVENT = "drone:v2-turn-footer-metric-mode";
const METRIC_MODES: readonly TurnFooterMetricMode[] = ["summary", "io", "speed"];

function isMetricMode(value: unknown): value is TurnFooterMetricMode {
	return value === "summary" || value === "io" || value === "speed";
}

function readMetricMode(): TurnFooterMetricMode {
	try {
		const raw = typeof localStorage === "undefined" ? null : localStorage.getItem(METRIC_MODE_STORAGE_KEY);
		return isMetricMode(raw) ? raw : "summary";
	} catch {
		return "summary";
	}
}

function writeMetricMode(mode: TurnFooterMetricMode): void {
	try {
		if (typeof localStorage !== "undefined") localStorage.setItem(METRIC_MODE_STORAGE_KEY, mode);
	} catch {
		// 隐私模式或配额受限时跳过持久化
	}
	if (typeof window !== "undefined") {
		window.dispatchEvent(new CustomEvent<TurnFooterMetricMode>(METRIC_MODE_SYNC_EVENT, { detail: mode }));
	}
}

function formatCost(cost: number): string {
	return `$${cost < 0.01 ? cost.toFixed(3) : cost.toFixed(2)}`;
}

function formatRate(rate: number): string {
	return rate >= 10 ? String(Math.round(rate)) : rate.toFixed(1);
}

function formatFooterMeta(
	timing: TurnTiming | undefined,
	usage: UsageDisplayTotal | undefined,
	running: boolean,
	mode: TurnFooterMetricMode,
	t: ReturnType<typeof useT>,
): string[] {
	if (running) return [];
	const duration =
		timing && timing.endedAt !== undefined
			? formatDuration(Math.max(0, timing.endedAt - timing.startedAt))
			: null;
	const hasTotal = usage != null && usage.total > 0;
	const costText = usage?.cost != null && usage.cost > 0 ? formatCost(usage.cost) : null;

	if (mode === "io") {
		const parts: string[] = [];
		if (usage && (usage.input > 0 || usage.output > 0 || usage.total > 0)) {
			parts.push(
				t("message.v2.footer.inOut", {
					input: formatTokens(usage.input),
					output: formatTokens(usage.output),
				}),
			);
			if (usage.cacheRead > 0) {
				parts.push(t("message.v2.footer.cacheRead", { cache: formatTokens(usage.cacheRead) }));
			}
			return parts;
		}
		return duration ? [duration] : [];
	}

	if (mode === "speed") {
		const parts: string[] = [];
		if (duration) parts.push(duration);
		const rate = timing ? deriveAverageOutputRate(usage?.output, timing.startedAt, timing.endedAt) : null;
		if (rate != null && rate > 0) {
			parts.push(t("message.v2.footer.outputRate", { rate: formatRate(rate) }));
		} else if (hasTotal) {
			parts.push(t("message.v2.footer.totalTokens", { total: formatTokens(usage.total) }));
		}
		return parts;
	}

	const parts: string[] = [];
	if (duration) parts.push(duration);
	if (hasTotal) parts.push(t("message.v2.footer.totalTokens", { total: formatTokens(usage.total) }));
	if (costText) parts.push(costText);
	return parts;
}

function formatFooterTooltip(
	timing: TurnTiming | undefined,
	usage: UsageDisplayTotal | undefined,
	t: ReturnType<typeof useT>,
): string {
	const summary: string[] = [];
	if (timing && timing.endedAt !== undefined) {
		summary.push(formatDuration(Math.max(0, timing.endedAt - timing.startedAt)));
	}
	if (usage && usage.total > 0) {
		summary.push(t("message.v2.footer.totalTokens", { total: formatTokens(usage.total) }));
		summary.push(
			t("message.v2.footer.inOut", {
				input: formatTokens(usage.input),
				output: formatTokens(usage.output),
			}),
		);
		if (usage.cacheRead > 0) {
			summary.push(t("message.v2.footer.cacheRead", { cache: formatTokens(usage.cacheRead) }));
		}
	}
	const rate = timing ? deriveAverageOutputRate(usage?.output, timing.startedAt, timing.endedAt) : null;
	if (rate != null && rate > 0) {
		summary.push(t("message.v2.footer.outputRate", { rate: formatRate(rate) }));
	}
	if (usage?.cost != null && usage.cost > 0) {
		summary.push(formatCost(usage.cost));
	}
	const hint = t("message.v2.footer.toggleHint");
	return summary.length > 0 ? `${summary.join(" · ")}\n${hint}` : hint;
}

/**
 * V2 轮末状态行：左侧「上下文用量（点击打开右栏文件与上下文）」+「复制正文」；
 * 右侧可点击切换的等宽元信息（耗时·总量·费用 / 入·出·缓存 / 耗时·速率）；
 * 主会话流不显示任何百分比，占比只在右栏 ContextView 查看。
 */
export function V2TurnFooter({
	timing,
	usage,
	running,
	replyText,
	onOpenContext,
}: {
	timing?: TurnTiming;
	usage?: UsageDisplayTotal;
	running: boolean;
	replyText?: string;
	onOpenContext: () => void;
}) {
	const t = useT();
	const sessionId = useSessionsStore((s) => s.activeSessionId);
	const context = useContextUsage(sessionId);
	const [copied, setCopied] = useState(false);
	const [metricMode, setMetricMode] = useState<TurnFooterMetricMode>(readMetricMode);
	const timerRef = useRef<number | undefined>(undefined);

	useEffect(() => () => window.clearTimeout(timerRef.current), []);
	useEffect(() => {
		const onSync = (event: Event) => {
			const next = (event as CustomEvent<unknown>).detail;
			if (isMetricMode(next)) setMetricMode(next);
		};
		window.addEventListener(METRIC_MODE_SYNC_EVENT, onSync);
		return () => window.removeEventListener(METRIC_MODE_SYNC_EVENT, onSync);
	}, []);

	const contextLabel =
		context?.tokens != null
			? t("message.v2.footer.contextShort", { used: formatTokens(context.tokens) })
			: t("message.v2.footer.contextDefault");

	const meta = formatFooterMeta(timing, usage, running, metricMode, t);
	const metaTitle = formatFooterTooltip(timing, usage, t);

	const cycleMetricMode = () => {
		const idx = METRIC_MODES.indexOf(metricMode);
		const next = METRIC_MODES[(idx + 1) % METRIC_MODES.length] ?? "summary";
		setMetricMode(next);
		writeMetricMode(next);
	};

	const copyBody = () => {
		if (!replyText) return;
		void navigator.clipboard
			.writeText(replyText)
			.then(() => {
				setCopied(true);
				window.clearTimeout(timerRef.current);
				timerRef.current = window.setTimeout(() => setCopied(false), 1800);
			})
			.catch(() => setCopied(false));
	};

	if (running && meta.length === 0) return null;

	return (
		<div className="v2-turn-foot" data-testid="v2-turn-footer">
			<div className="v2-turn-foot-actions">
				<V2Button variant="ghost" size="xs" className="v2-foot-btn" onClick={onOpenContext}>
					{contextLabel}
				</V2Button>
				{replyText && (
					<V2Button variant="ghost" size="xs" className="v2-foot-btn" onClick={copyBody}>
						{copied ? t("message.v2.footer.copied") : t("message.v2.footer.copyBody")}
					</V2Button>
				)}
			</div>
			{meta.length > 0 && (
				<button
					type="button"
					className="v2-turn-foot-meta v2-turn-foot-meta-toggle"
					data-testid="v2-turn-footer-metric-toggle"
					data-metric-mode={metricMode}
					onClick={cycleMetricMode}
					title={metaTitle}
					aria-label={metaTitle}
				>
					{meta.map((item, idx) => (
						<span key={`${metricMode}:${item}`}>
							{idx > 0 && <span className="v2-turn-foot-sep"> · </span>}
							{item}
						</span>
					))}
				</button>
			)}
		</div>
	);
}
