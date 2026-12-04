import type { TurnTiming, UsageDisplayTotal } from "@drone/shared";
import { useEffect, useRef, useState } from "react";
import { useContextUsage } from "../../hooks/use-context-usage";
import { useT } from "../../i18n";
import { formatDuration } from "../../lib/format";
import { useSessionsStore } from "../../stores/sessions";
import { formatTokens } from "./context-model";

function formatFooterMeta(
	timing: TurnTiming | undefined,
	usage: UsageDisplayTotal | undefined,
	running: boolean,
	t: ReturnType<typeof useT>,
): string[] {
	const parts: string[] = [];
	if (timing && !running && timing.endedAt !== undefined) {
		parts.push(formatDuration(Math.max(0, timing.endedAt - timing.startedAt)));
	}
	if (!running && usage) {
		if (usage.cacheRate != null && usage.cacheRate > 0) {
			parts.push(t("message.v2.footer.cacheHit", { pct: (usage.cacheRate * 100).toFixed(1) }));
		}
		if (usage.cost != null && usage.cost > 0) {
			parts.push(`$${usage.cost < 0.01 ? usage.cost.toFixed(3) : usage.cost.toFixed(2)}`);
		}
	}
	return parts;
}

/**
 * V2 轮末状态行：左侧「上下文用量（点击打开右栏文件与上下文）」+「复制正文」；
 * 右侧等宽元信息（耗时 · 缓存命中 · 费用）。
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
	const timerRef = useRef<number | undefined>(undefined);

	useEffect(() => () => window.clearTimeout(timerRef.current), []);

	const contextLabel =
		context?.tokens != null
			? context.percent != null
				? t("message.v2.footer.context", {
						used: formatTokens(context.tokens),
						pct: context.percent.toFixed(1),
					})
				: t("message.v2.footer.contextShort", { used: formatTokens(context.tokens) })
			: t("message.v2.footer.contextDefault");

	const meta = formatFooterMeta(timing, usage, running, t);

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
				<button type="button" className="v2-foot-btn" onClick={onOpenContext}>
					{contextLabel}
				</button>
				{replyText && (
					<button type="button" className="v2-foot-btn" onClick={copyBody}>
						{copied ? t("message.v2.footer.copied") : t("message.v2.footer.copyBody")}
					</button>
				)}
			</div>
			{meta.length > 0 && (
				<div className="v2-turn-foot-meta">
					{meta.map((item, idx) => (
						<span key={item}>
							{idx > 0 && <span className="v2-turn-foot-sep"> · </span>}
							{item}
						</span>
					))}
				</div>
			)}
		</div>
	);
}
