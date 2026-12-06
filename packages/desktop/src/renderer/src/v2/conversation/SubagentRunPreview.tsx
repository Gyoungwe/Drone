import type { SubagentRunUi } from "@drone/shared";
import MarkdownRender from "markstream-react";
import { type CSSProperties, useEffect, useId, useMemo, useRef, useState } from "react";
import { SubagentAvatar } from "../../components/chat/SubagentAvatar";
import { avatarStateForPanelStatus, avatarStateForRunUi } from "../../components/chat/subagent-avatar";
import { useT } from "../../i18n";
import { PopoverCard, V2Button } from "../primitives";
import { BotChainInspectorModal } from "./BotChainInspectorModal";
import { type ChainNode, groupChainNodesByBot } from "./chain-trajectory";
import { extractSubagentPreviewLines, summarizeSubagentOutput } from "./process-model";

type T = ReturnType<typeof useT>;

function runTone(item: SubagentRunUi): string {
	if (item.verdict === "pass") return "is-pass";
	if (item.verdict === "issue") return "is-issue";
	if (item.verdict === "blocked" || item.status === "error") return "is-blocked";
	if (item.status === "running") return "is-running";
	return "is-done";
}

function runStatusLabel(item: SubagentRunUi, t: T): string {
	if (item.verdict) return t(`handoffs.verdict.${item.verdict}`);
	if (item.status === "running") return t("message.subagent.running");
	if (item.status === "error") return t("message.subagent.failed");
	return t("message.subagent.done");
}

function HoverPreviewCard({
	id,
	anchorName,
	label,
	tone,
	statusLabel,
	task,
	lines,
	onMouseEnter,
	onMouseLeave,
	t,
}: {
	id: string;
	anchorName: string;
	label: string;
	tone: string;
	statusLabel: string;
	task?: string;
	lines: readonly string[];
	onMouseEnter: () => void;
	onMouseLeave: () => void;
	t: T;
}) {
	return (
		<PopoverCard
			id={id}
			mode="manual"
			open
			anchorName={anchorName}
			placement="bottom-start"
			ariaLabel={label}
			className="v2-subrun-hovercard"
			testId="subagent-hover-preview"
		>
			<div role="tooltip" onMouseEnter={onMouseEnter} onMouseLeave={onMouseLeave}>
				<div className="v2-subrun-hover-head">
					<span className="v2-subrun-hover-route">{label}</span>
					<span className={`v2-chain-verdict ${tone}`}>{statusLabel}</span>
				</div>
				{task && (
					<div className="v2-subrun-hover-sec">
						<span className="v2-subrun-hover-label">{t("message.v2.subagent.taskLabel")}</span>
						<p className="v2-subrun-hover-task">{task}</p>
					</div>
				)}
				<div className="v2-subrun-hover-sec">
					<span className="v2-subrun-hover-label">{t("message.v2.subagent.summaryLabel")}</span>
					{lines.length > 0 ? (
						<ul className="v2-subrun-hover-lines">
							{lines.map((line, idx) => (
								// biome-ignore lint/suspicious/noArrayIndexKey: static preview snippet lines
								<li key={idx}>{line}</li>
							))}
						</ul>
					) : (
						<p className="v2-subrun-hover-muted">{t("message.v2.subagent.noOutputYet")}</p>
					)}
				</div>
				<div className="v2-subrun-hover-foot">{t("message.v2.subagent.clickHint")}</div>
			</div>
		</PopoverCard>
	);
}

function useHoverDelay(disabled: boolean) {
	const [open, setOpen] = useState(false);
	const openTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
	const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
	const clear = () => {
		if (openTimer.current) clearTimeout(openTimer.current);
		if (closeTimer.current) clearTimeout(closeTimer.current);
		openTimer.current = null;
		closeTimer.current = null;
	};
	useEffect(
		() => () => {
			if (openTimer.current) clearTimeout(openTimer.current);
			if (closeTimer.current) clearTimeout(closeTimer.current);
		},
		[],
	);
	const scheduleOpen = () => {
		if (disabled) return;
		if (closeTimer.current) clearTimeout(closeTimer.current);
		closeTimer.current = null;
		if (open || openTimer.current) return;
		openTimer.current = setTimeout(() => {
			openTimer.current = null;
			setOpen(true);
		}, 180);
	};
	const scheduleClose = () => {
		if (openTimer.current) clearTimeout(openTimer.current);
		openTimer.current = null;
		closeTimer.current = setTimeout(() => {
			closeTimer.current = null;
			setOpen(false);
		}, 120);
	};
	const dismiss = () => {
		clear();
		setOpen(false);
	};
	useEffect(() => {
		if (!open) return;
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.key !== "Escape") return;
			if (openTimer.current) clearTimeout(openTimer.current);
			if (closeTimer.current) clearTimeout(closeTimer.current);
			openTimer.current = null;
			closeTimer.current = null;
			setOpen(false);
		};
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, [open]);
	return { open, scheduleOpen, scheduleClose, dismiss };
}

function ExpandedReportPanel({
	task,
	output,
	liveHint,
	onInspect,
	t,
}: {
	task?: string;
	output?: string;
	liveHint?: string;
	onInspect?: () => void;
	t: T;
}) {
	return (
		<div className="v2-subrun-expanded" data-testid="subagent-expanded-report">
			{task && (
				<div className="v2-subrun-expanded-task">
					<span className="v2-subrun-hover-label">{t("message.v2.subagent.taskLabel")}</span>
					<span>{task}</span>
				</div>
			)}
			<div className="v2-subrun-expanded-body">
				{output?.trim() ? (
					<div className="markdown-body select-text">
						<MarkdownRender content={output} final fade={false} deferNodesUntilVisible={false} />
					</div>
				) : (
					<p className="v2-subrun-hover-muted">{liveHint || t("message.v2.subagent.noOutputYet")}</p>
				)}
			</div>
			{onInspect && (
				<div className="v2-subrun-expanded-foot">
					<V2Button variant="link" size="xs" onClick={onInspect}>
						{t("message.v2.subagent.openFullInspector")}
					</V2Button>
				</div>
			)}
		</div>
	);
}

function SubagentRunPreviewRow({
	item,
	output,
	onInspect,
	t,
}: {
	item: SubagentRunUi;
	output?: string;
	onInspect?: () => void;
	t: T;
}) {
	const [expanded, setExpanded] = useState(false);
	const hover = useHoverDelay(expanded);
	const tooltipId = useId();
	const anchorName = `--subrun-${tooltipId.replaceAll(/[^a-zA-Z0-9_-]/gu, "")}`;
	const avatarState = item.panel
		? avatarStateForPanelStatus(item.panel.status)
		: avatarStateForRunUi(item.status, { expectsReply: item.supervisorRequest?.expectsReply === true });
	const label = item.from && item.to ? `${item.from} → ${item.to}` : item.agent;
	const tone = runTone(item);
	const statusLabel = runStatusLabel(item, t);
	const liveHint = item.status === "running" ? (item.currentAction ?? item.statusText) : item.statusText;
	const inlineText = summarizeSubagentOutput(output, liveHint) || item.task;
	const previewLines = extractSubagentPreviewLines(output, liveHint, 5);

	return (
		<div className={`v2-subrun-wrap${expanded ? " is-expanded" : ""}`}>
			<button
				type="button"
				className={`v2-subrun-row ${tone}`}
				style={{ anchorName } as CSSProperties}
				data-testid="subagent-run-row"
				aria-expanded={expanded}
				aria-describedby={hover.open ? tooltipId : undefined}
				onMouseEnter={hover.scheduleOpen}
				onMouseLeave={hover.scheduleClose}
				onFocus={hover.scheduleOpen}
				onBlur={hover.scheduleClose}
				onClick={() => {
					hover.dismiss();
					setExpanded((prev) => !prev);
				}}
			>
				<SubagentAvatar
					name={item.to ?? item.agent}
					source={item.panel?.source}
					size="md"
					state={avatarState}
				/>
				<span className="v2-subrun-label">{label}</span>
				{inlineText && <span className="v2-subrun-summary">{inlineText}</span>}
				<span className={`v2-chain-verdict ${tone}`}>
					{statusLabel}
					<span className="v2-subrun-caret" aria-hidden="true">
						{expanded ? " ▴" : " ▾"}
					</span>
				</span>
			</button>
			{hover.open && !expanded && (
				<HoverPreviewCard
					id={tooltipId}
					anchorName={anchorName}
					label={label}
					tone={tone}
					statusLabel={statusLabel}
					task={item.task}
					lines={previewLines}
					onMouseEnter={hover.scheduleOpen}
					onMouseLeave={hover.scheduleClose}
					t={t}
				/>
			)}
			{expanded && (
				<ExpandedReportPanel
					task={item.task}
					output={output}
					liveHint={liveHint}
					onInspect={onInspect}
					t={t}
				/>
			)}
		</div>
	);
}

/** 主对话流内嵌的 Bot 联动条：单行摘要 + Hover 悬停预览卡 + Click 展开报告与完整交互弹窗。 */
export function SubagentRunsStrip({
	runs,
	outputs,
	chain,
}: {
	runs: readonly SubagentRunUi[];
	outputs?: Record<string, string>;
	chain?: readonly ChainNode[];
}) {
	const t = useT();
	const [inspectTarget, setInspectTarget] = useState<{ botId: string; runId?: string } | null>(null);
	const groups = useMemo(() => {
		if (chain && chain.length > 0) return groupChainNodesByBot(chain);
		const fallbackNodes: ChainNode[] = runs.map((r, i) => {
			const id = r.runId ?? r.key ?? `run:${i}`;
			const output = (r.runId ? outputs?.[r.runId] : undefined) ?? outputs?.[r.key];
			return {
				id,
				runId: id,
				from: r.from ?? "main",
				to: r.to ?? r.agent,
				status: r.status === "running" ? "running" : r.status === "error" ? "error" : "done",
				verdict: r.verdict,
				handoffId: r.handoffId,
				task: r.task,
				output,
				sessionFile: r.sessionFile,
				statusText: r.statusText,
				depth: 0,
			};
		});
		return groupChainNodesByBot(fallbackNodes);
	}, [chain, runs, outputs]);

	return (
		<>
			<div className="v2-subrun-strip" data-testid="v2-process-subagents">
				{runs.map((item) => {
					const output = (item.runId ? outputs?.[item.runId] : undefined) ?? outputs?.[item.key];
					const botId = item.to ?? item.agent;
					return (
						<SubagentRunPreviewRow
							key={item.key}
							item={item}
							output={output}
							onInspect={() => setInspectTarget({ botId, runId: item.runId ?? item.key })}
							t={t}
						/>
					);
				})}
			</div>
			{inspectTarget && groups.length > 0 && (
				<BotChainInspectorModal
					groups={groups}
					initialBotId={inspectTarget.botId}
					initialRunId={inspectTarget.runId}
					onClose={() => setInspectTarget(null)}
				/>
			)}
		</>
	);
}
