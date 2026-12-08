import { literatureRecoverySummary, summarizeToolArgs } from "@drone/shared";
import { useEffect, useRef, useState } from "react";
import type { UIToolCall } from "../../stores/transcript";
import { ExpandArrowIcon } from "../icons";
import { observeResize } from "./shared-resize-observer";

/** 折叠态摘要（shared summarizeToolArgs：命令/路径/URL/目标优先，未知工具也不再吐 JSON）；插件 host-api 继续以此名暴露 */
export const summarizeArgs = summarizeToolArgs;

export const displayName = (name: string) => name.charAt(0).toUpperCase() + name.slice(1);

/** 工具调用行：无边框、默认折叠；折叠态 = 工具名 + 执行对象（单行渐变截断），展开显示完整参数与结果 */
/** 步骤耗时（ClawsGO 式行尾「5.3s」）：<1s 显示 0.Ns，<60s 一位小数，否则「m 分 s 秒」 */
export function formatStepDuration(ms: number): string {
	const s = Math.max(0, ms) / 1000;
	if (s < 60) return `${s < 10 ? s.toFixed(1) : Math.round(s)}s`;
	const m = Math.floor(s / 60);
	return `${m}m ${Math.round(s % 60)}s`;
}

export function ToolCallCard({ tool }: { tool: UIToolCall }) {
	const recovery =
		tool.name === "research_reconcile_literature"
			? literatureRecoverySummary(tool.output || "", navigator.language)
			: [];
	const summary = recovery.length ? recovery.slice(0, 2).join(" · ") : summarizeArgs(tool.args);
	/** 内容是否超过一行（决定渐变 + 箭头是否贴行尾） */
	const [overflowing, setOverflowing] = useState(false);
	const textRef = useRef<HTMLSpanElement>(null);
	const rowRef = useRef<HTMLElement>(null);

	// 挂载时 args 可能为空（流式 toolcall，textRef 未渲染）→ 随 summary 变化重测；
	// overflow:hidden 下 scrollWidth 恒为内容全宽，收缩后重测结果依然正确
	// biome-ignore lint/correctness/useExhaustiveDependencies: summary 是刻意的重跑触发器（effect 内只读 ref，args 流式增长时需重测）
	useEffect(() => {
		const check = () => {
			const el = textRef.current;
			const row = rowRef.current;
			if (!el || !row) return;
			const left = el.getBoundingClientRect().left - row.getBoundingClientRect().left;
			setOverflowing(el.scrollWidth > row.clientWidth - left);
		};
		check();
		const row = rowRef.current;
		if (!row) return;
		return observeResize(row, check);
	}, [summary]);

	// running 时工具名加高光扫过动画（与 MetaGroup 状态行同款光带渐变）
	const nameClass = `shrink-0 font-mono text-[13px] font-semibold text-ink-dim transition-colors group-hover/row:text-ink${
		tool.state === "running" ? " shimmer" : ""
	}`;
	const summaryClass =
		"relative overflow-hidden whitespace-nowrap font-mono text-[12px] text-ink-faint transition-colors group-hover/row:text-ink";

	return (
		<details className="group/dets drawer-details">
			<summary
				ref={rowRef}
				className="meta-step-row group/row flex cursor-pointer items-center gap-2 py-0.5 select-none [&::-webkit-details-marker]:hidden"
				data-state={tool.state}
			>
				<span className={nameClass}>{displayName(tool.name)}</span>
				{summary && (
					<span
						ref={textRef}
						className={overflowing ? `${summaryClass} min-w-0 flex-1` : `${summaryClass} shrink-0`}
					>
						{summary}
						{overflowing && (
							<span className="pointer-events-none absolute inset-y-0 right-0 w-10 bg-gradient-to-l from-canvas to-transparent" />
						)}
					</span>
				)}
				{tool.state === "running" && summary && (
					<span className="shrink-0 font-mono text-[12px] text-ink-faint transition-colors group-hover/row:text-ink-2">
						…
					</span>
				)}
				<ExpandArrowIcon className="shrink-0 text-ink-faint opacity-0 transition-[opacity,transform,color] group-hover/row:opacity-100 group-hover/row:text-ink-2 group-open/dets:rotate-90" />
				{tool.state !== "running" && tool.startedAt != null && tool.endedAt != null && (
					<span
						className="ml-auto shrink-0 pl-2 text-[11px] text-ink-faint tabular-nums"
						data-testid="tool-duration"
					>
						{formatStepDuration(tool.endedAt - tool.startedAt)}
					</span>
				)}
			</summary>
			<div className="flex flex-col gap-2 py-1 pl-4">
				{tool.args && (
					<pre className="max-h-56 overflow-y-auto font-mono text-[12px] leading-relaxed break-all whitespace-pre-wrap text-ink-dim select-text">
						{tool.args}
					</pre>
				)}
				{recovery.length > 0 && (
					<div role="status">
						{recovery.map((line) => (
							<p key={line}>{line}</p>
						))}
					</div>
				)}
				{tool.output && (
					<pre className="max-h-56 overflow-y-auto font-mono text-[12px] leading-relaxed break-all whitespace-pre-wrap text-ink-2 select-text">
						{tool.output}
					</pre>
				)}
			</div>
		</details>
	);
}
