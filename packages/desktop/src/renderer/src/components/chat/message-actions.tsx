import { useEffect, useRef, useState } from "react";
import { useSessionBusy, useSessionReadOnly } from "../../hooks/use-session-state";
import { useT } from "../../i18n";
import { useSessionsStore } from "../../stores/sessions";
import { CopyActionIcon, CopyCheckIcon, ForkIcon, UndoIcon } from "../icons";
import { Tooltip } from "../ui/Tooltip";

export interface CopyButtonProps {
	text: string;
	label?: string;
	copiedLabel?: string;
	tooltipSide?: "top" | "bottom";
	tooltipAlign?: "center" | "end";
	className?: string;
	testId?: string;
	onCopyResult?: (ok: boolean) => void;
}

const ICON_BTN_BASE =
	"flex h-6 w-6 items-center justify-center rounded-md text-ink-faint transition-colors duration-150 hover:bg-border/70 hover:text-ink-2 disabled:cursor-not-allowed";

/** 复制按钮（用户气泡 / 助手轮末 / 代码块 / 表格卡片共用）：复制成功短暂变为对勾 */
export function CopyButton({
	text,
	label,
	copiedLabel,
	tooltipSide = "top",
	tooltipAlign = "center",
	className,
	testId,
	onCopyResult,
}: CopyButtonProps) {
	const t = useT();
	const [copied, setCopied] = useState(false);
	const timerRef = useRef(0);

	useEffect(() => () => window.clearTimeout(timerRef.current), []);

	const idleLabel = label ?? t("message.copy");
	const doneLabel = copiedLabel ?? t("message.copied");
	const activeLabel = copied ? doneLabel : idleLabel;

	const handleCopy = () => {
		navigator.clipboard
			.writeText(text)
			.then(() => {
				setCopied(true);
				onCopyResult?.(true);
				window.clearTimeout(timerRef.current);
				timerRef.current = window.setTimeout(() => setCopied(false), 1400);
			})
			.catch(() => {
				setCopied(false);
				onCopyResult?.(false);
			});
	};

	return (
		<Tooltip side={tooltipSide} align={tooltipAlign} label={activeLabel}>
			<button
				type="button"
				onClick={handleCopy}
				aria-label={activeLabel}
				data-testid={testId}
				data-copied={copied ? "true" : undefined}
				className={className ? `${ICON_BTN_BASE} ${className}` : ICON_BTN_BASE}
			>
				{copied ? <CopyCheckIcon className="text-ok" /> : <CopyActionIcon />}
			</button>
		</Tooltip>
	);
}

/** 分叉按钮：以该 assistant 消息为结尾生成新会话并切换；agent 运行、压缩或分叉中禁用 */
export function ForkButton({
	entryId,
	matchText,
	className,
	testId,
}: {
	entryId?: string;
	matchText: string;
	className?: string;
	testId?: string;
}) {
	const t = useT();
	const activeSessionId = useSessionsStore((s) => s.activeSessionId);
	const sessionBusy = useSessionBusy(activeSessionId);
	const forkSession = useSessionsStore((s) => s.forkSession);
	const [forking, setForking] = useState(false);
	// 只读会话（subagent 检视）不提供分叉
	const readOnly = useSessionReadOnly();
	if (readOnly) return null;

	const handleFork = () => {
		if (forking || sessionBusy) return;
		setForking(true);
		// entryId 精确定位（历史消息）；流式刚提交的消息无 entryId，按正文文本兜底匹配
		void forkSession(entryId ? { entryId } : { text: matchText }).finally(() => setForking(false));
	};

	const label = t("message.fork");
	return (
		<Tooltip side="top" label={label}>
			<button
				type="button"
				onClick={handleFork}
				disabled={sessionBusy || forking}
				aria-label={label}
				data-testid={testId}
				className={className ? `${ICON_BTN_BASE} ${className}` : ICON_BTN_BASE}
			>
				<ForkIcon />
			</button>
		</Tooltip>
	);
}

/** 撤回按钮：会话回退到该用户消息之前，内容放回输入框继续编辑；agent 运行或压缩中禁用 */
export function RecallButton({
	entryId,
	matchText,
	timestamp,
}: {
	entryId?: string;
	matchText: string;
	timestamp: number;
}) {
	const t = useT();
	const activeSessionId = useSessionsStore((s) => s.activeSessionId);
	const sessionBusy = useSessionBusy(activeSessionId);
	const recallMessage = useSessionsStore((s) => s.recallMessage);
	const [recalling, setRecalling] = useState(false);
	// 只读会话（subagent 检视）不提供撤回
	const readOnly = useSessionReadOnly();
	if (readOnly) return null;

	const handleRecall = () => {
		if (recalling || sessionBusy) return;
		setRecalling(true);
		// entryId 精确定位（历史消息）；实时消息无 entryId，按持久化文本+时间戳兑底匹配
		void recallMessage({ entryId, text: matchText || undefined, timestamp }).finally(() =>
			setRecalling(false),
		);
	};

	const label = t("message.recall");
	return (
		<Tooltip side="top" label={label}>
			<button
				type="button"
				onClick={handleRecall}
				disabled={sessionBusy || recalling}
				aria-label={label}
				className={ICON_BTN_BASE}
			>
				<UndoIcon />
			</button>
		</Tooltip>
	);
}
