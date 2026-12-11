import { deriveAverageOutputRate, type TurnTiming, type UsageDisplayTotal } from "@drone/shared";
import { useEffect, useState } from "react";
import { CopyButton, ForkButton } from "../../components/chat/message-actions";
import { PanelRightIcon } from "../../components/icons";
import { Tooltip } from "../../components/ui/Tooltip";
import { useContextUsage } from "../../hooks/use-context-usage";
import { useT } from "../../i18n";
import { formatDuration } from "../../lib/format";
import { readStorageString, writeStorageString } from "../../lib/storage";
import { useSessionsStore } from "../../stores/sessions";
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
	const raw = readStorageString(METRIC_MODE_STORAGE_KEY);
	return isMetricMode(raw) ? raw : "summary";
}

function writeMetricMode(mode: TurnFooterMetricMode): void {
	writeStorageString(METRIC_MODE_STORAGE_KEY, mode);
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

function useTurnFooterMetricMode() {
	const [metricMode, setMetricMode] = useState<TurnFooterMetricMode>(readMetricMode);
	useEffect(() => {
		const onSync = (event: Event) => {
			const next = (event as CustomEvent<unknown>).detail;
			if (isMetricMode(next)) setMetricMode(next);
		};
		window.addEventListener(METRIC_MODE_SYNC_EVENT, onSync);
		return () => window.removeEventListener(METRIC_MODE_SYNC_EVENT, onSync);
	}, []);
	const cycleMetricMode = () => {
		const idx = METRIC_MODES.indexOf(metricMode);
		const next = METRIC_MODES[(idx + 1) % METRIC_MODES.length] ?? "summary";
		setMetricMode(next);
		writeMetricMode(next);
	};
	return { metricMode, cycleMetricMode };
}

/**
 * V2 轮末状态行：左侧统一动作组「复制正文 + 从此处分叉 + 上下文用量（点击打开右栏文件与上下文）」；
 * 右侧可点击切换的等宽元信息（耗时·总量·费用 / 入·出·缓存 / 耗时·速率）；
 * 主会话流不显示任何百分比，占比只在右栏 ContextView 查看。
 */
export function V2TurnFooter({
	timing,
	usage,
	running,
	replyText,
	forkEntryId,
	forkMatchText,
	onOpenContext,
	showFork = true,
	sessionId: explicitSessionId,
}: {
	timing?: TurnTiming;
	usage?: UsageDisplayTotal;
	running: boolean;
	replyText?: string;
	forkEntryId?: string;
	forkMatchText?: string;
	onOpenContext?: () => void;
	showFork?: boolean;
	sessionId?: string | null;
}) {
	const t = useT();
	const storeSessionId = useSessionsStore((s) => s.activeSessionId);
	const sessionId = explicitSessionId !== undefined ? explicitSessionId : storeSessionId;
	const context = useContextUsage(onOpenContext ? sessionId : null);
	const { metricMode, cycleMetricMode } = useTurnFooterMetricMode();

	const contextLabel =
		context?.tokens != null
			? t("message.v2.footer.contextShort", { used: formatTokens(context.tokens) })
			: t("message.v2.footer.contextDefault");

	const meta = formatFooterMeta(timing, usage, running, metricMode, t);
	const metaTitle = formatFooterTooltip(timing, usage, t);
	if (running && meta.length === 0) return null;
	const forkText = forkMatchText ?? replyText;

	return (
		<div className="v2-turn-foot" data-testid="v2-turn-footer">
			<div className="v2-turn-foot-actions" role="toolbar" aria-label={t("message.v2.footer.actionsAria")}>
				{replyText && (
					<CopyButton
						text={replyText}
						label={t("message.v2.footer.copyBody")}
						copiedLabel={t("message.v2.footer.copied")}
						tooltipSide="top"
						className="v2-turn-foot-icon-btn"
						testId="v2-turn-footer-copy"
					/>
				)}
				{showFork && !running && forkText && (
					<ForkButton
						entryId={forkEntryId}
						matchText={forkText}
						className="v2-turn-foot-icon-btn"
						testId="v2-turn-footer-fork"
					/>
				)}
				{onOpenContext && (
					<Tooltip side="top" label={contextLabel}>
						<button
							type="button"
							className="v2-turn-foot-icon-btn flex h-6 w-6 items-center justify-center rounded-md text-ink-faint transition-colors duration-150 hover:bg-border/70 hover:text-ink-2"
							data-testid="v2-turn-footer-context"
							aria-label={contextLabel}
							onClick={onOpenContext}
						>
							<PanelRightIcon size={14} />
						</button>
					</Tooltip>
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
