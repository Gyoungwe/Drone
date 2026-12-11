import type { ProgressDisplay } from "../progress-display";
import type { ChatRow } from "./chat-rows";
import { type SummarySegment, summarizeCategories } from "./meta-summary";
import type { SubagentRunUi, UIMessage } from "./types";

/**
 * 过程块（ProcessBlock）：把一轮里「阶段说明 + 折叠工具组」这些连续的过程性行折成一个可整体收起的段。
 *
 * 消息流只讲结论——用户消息、正文、子代理结果、轮末页脚都保持独立行；夹在中间的过程行
 * （metaGroup / 只有 progress 没有正文的 assistant 消息）在渲染层合并为一个 ProcessBlock：
 *   - 运行中自动展开（用户能看到实时活动）；结束后默认收成一行摘要（N 阶段 · 工具分类汇总）；
 *   - 单独一条 metaGroup 且没有阶段说明时不包（它本身已经是一行）。
 *
 * 纯函数、零 React：桌面 MessageList 的过程呈现归约。
 */
export interface ProcessSegment {
	kind: "process";
	key: string;
	/** 当前活动用户回合内的过程段；结束阶段仍显示中性标题，避免误报「本轮完成」。 */
	turnActive?: boolean;
	/** 段内原始行（渲染层按原规则逐行渲染，保住 MetaGroup 的实时 working 行为） */
	rows: ChatRow[];
	/** 段内是否有仍在工作的折叠组（决定自动展开） */
	working: boolean;
	/** 阶段说明条数（progress 行） */
	stages: number;
	/** 工具调用总数（不含 subagent，见 meta-summary EXCLUDED_TOOLS） */
	tools: number;
	/** 子代理数 */
	subagents: number;
	/** 工具分类汇总（首见顺序） */
	categories: SummarySegment[];
	/** 最新一条阶段说明（收起态摘要用） */
	latestStage?: ProgressDisplay;
	/** 运行中的实时状态文本（来自最新折叠组） */
	statusText?: string;
	/** P14 Stopped：本段所属轮次被用户停止，末尾显示「已停止」 */
	stopped?: boolean;
}

export type ChatRowOrProcess = ChatRow | ProcessSegment;

function isProgressRow(row: ChatRow): row is Extract<ChatRow, { kind: "message" }> {
	return (
		row.kind === "message" &&
		row.message.kind === "assistant" &&
		Boolean(row.message.progress) &&
		!row.message.text
	);
}

type SubagentRow =
	| Extract<ChatRow, { kind: "streamingSubagents" }>
	| (Extract<ChatRow, { kind: "message" }> & { message: Extract<UIMessage, { kind: "subagent" }> });

function isSubagentRow(row: ChatRow): row is SubagentRow {
	return row.kind === "streamingSubagents" || (row.kind === "message" && row.message.kind === "subagent");
}

function subagentRunsOf(row: SubagentRow): readonly SubagentRunUi[] {
	return row.kind === "streamingSubagents" ? row.runs : row.message.runs;
}

function mergeRunUpdates(previous: SubagentRunUi, next: SubagentRunUi): SubagentRunUi {
	const activities = new Map<string, NonNullable<SubagentRunUi["recentActivities"]>[number]>();
	for (const event of [...(previous.recentActivities ?? []), ...(next.recentActivities ?? [])]) {
		const key = event.toolCallId ? `call:${event.toolCallId}` : `seq:${event.seq}`;
		const current = activities.get(key);
		if (!current || event.seq >= current.seq) activities.set(key, event);
	}
	const recentActivities = [...activities.values()].sort((a, b) => a.seq - b.seq).slice(-12);
	return {
		...previous,
		...next,
		key: previous.key,
		startedAt: previous.startedAt ?? next.startedAt,
		activity: next.activity ?? previous.activity,
		...(recentActivities.length ? { recentActivities } : {}),
	};
}

function uniqueSubagentRows(rows: ChatRow[]): ChatRow[] {
	const runsByRow = new Map<number, SubagentRunUi[]>();
	const firstOccurrence = new Map<string, { rowIndex: number; runIndex: number }>();
	rows.forEach((row, rowIndex) => {
		if (!isSubagentRow(row)) return;
		const unique: SubagentRunUi[] = [];
		runsByRow.set(rowIndex, unique);
		for (const run of subagentRunsOf(row)) {
			if (!run.runId) {
				unique.push(run);
				continue;
			}
			const first = firstOccurrence.get(run.runId);
			if (!first) {
				firstOccurrence.set(run.runId, { rowIndex, runIndex: unique.length });
				unique.push(run);
				continue;
			}
			const firstRuns = runsByRow.get(first.rowIndex);
			const previous = firstRuns?.[first.runIndex];
			if (previous && firstRuns) firstRuns[first.runIndex] = mergeRunUpdates(previous, run);
		}
	});
	const result: ChatRow[] = [];
	rows.forEach((row, rowIndex) => {
		if (!isSubagentRow(row)) {
			result.push(row);
			return;
		}
		const runs = runsByRow.get(rowIndex) ?? [];
		if (runs.length === 0) return;
		result.push(
			row.kind === "streamingSubagents" ? { ...row, runs } : { ...row, message: { ...row.message, runs } },
		);
	});
	return result;
}

function aggregateEvaporatedRows(rows: ChatRow[]): ChatRow[] {
	const output: ChatRow[] = [];
	let aggregateIndex: number | null = null;
	for (const row of rows) {
		if (row.kind === "message" && row.message.kind === "user") aggregateIndex = null;
		if (row.kind === "message" && row.message.kind === "system" && row.message.evaporated) {
			const previous = aggregateIndex === null ? undefined : output[aggregateIndex];
			if (
				aggregateIndex !== null &&
				previous?.kind === "message" &&
				previous.message.kind === "system" &&
				previous.message.evaporated
			) {
				output[aggregateIndex] = {
					...previous,
					message: {
						...previous.message,
						evaporated: { count: previous.message.evaporated.count + row.message.evaporated.count },
					},
				};
			} else {
				aggregateIndex = output.length;
				output.push(row);
			}
			continue;
		}
		output.push(row);
	}
	return output;
}

function appendMissingAbortedEvents(rows: ChatRow[]): ChatRow[] {
	const output: ChatRow[] = [];
	for (let index = 0; index < rows.length; index++) {
		const row = rows[index];
		if (!row) continue;
		output.push(row);
		if (row.kind !== "message" || row.message.kind !== "assistant" || !row.message.stopped) continue;
		const next = rows[index + 1];
		if (
			next?.kind === "message" &&
			next.message.kind === "system" &&
			next.message.sessionEvent?.type === "aborted"
		)
			continue;
		output.push({
			kind: "message",
			key: `${row.message.id}:aborted`,
			message: {
				kind: "system",
				id: `${row.message.id}:aborted`,
				text: "",
				timestamp: row.message.timestamp,
				sessionEvent: { type: "aborted" },
			},
			metaInGroup: false,
			showActions: false,
			streaming: false,
		});
	}
	return output;
}

function isJevRouteRow(row: ChatRow): boolean {
	return (
		row.kind === "message" &&
		row.message.kind === "assistant" &&
		row.message.route?.source === "jev" &&
		!row.message.text &&
		!row.message.thinking &&
		row.message.tools.length === 0
	);
}

function isHiddenRouteRow(row: ChatRow): boolean {
	return (
		row.kind === "message" &&
		row.message.kind === "assistant" &&
		Boolean(row.message.route) &&
		row.message.route?.source !== "jev" &&
		!row.message.text &&
		!row.message.thinking &&
		row.message.tools.length === 0
	);
}

function isContextRecallRow(row: ChatRow): boolean {
	return (
		row.kind === "message" &&
		row.message.kind === "assistant" &&
		Boolean(row.message.contextRecall) &&
		!row.message.text &&
		!row.message.thinking &&
		row.message.tools.length === 0
	);
}

function isProcessRow(row: ChatRow): boolean {
	return (
		row.kind === "metaGroup" ||
		isProgressRow(row) ||
		isSubagentRow(row) ||
		isJevRouteRow(row) ||
		isContextRecallRow(row) ||
		isHiddenRouteRow(row)
	);
}

function isStoppedRow(row: ChatRow | undefined): boolean {
	return row?.kind === "message" && row.message.kind === "assistant" && row.message.stopped === true;
}

function buildSegment(rows: ChatRow[], stoppedAfter = false, turnActive = false): ProcessSegment {
	const metaRows = rows.filter((r): r is Extract<ChatRow, { kind: "metaGroup" }> => r.kind === "metaGroup");
	const subagentRuns = rows.filter(isSubagentRow).flatMap(subagentRunsOf);
	const items = metaRows.flatMap((r) => r.items);
	const metaSubagents = metaRows.reduce((sum, r) => sum + r.subagentCount, 0);
	const subagents = Math.max(metaSubagents, subagentRuns.length);
	const categories = summarizeCategories(items, subagents);
	const tools = categories.filter((c) => c.category !== "subagent").reduce((sum, c) => sum + c.count, 0);
	const stageRows = rows.filter(isProgressRow);
	const last = stageRows.at(-1);
	const latestStage = last && last.message.kind === "assistant" ? last.message.progress : undefined;
	const working = metaRows.some((r) => r.working) || subagentRuns.some((r) => r.status === "running");
	const statusText = [...metaRows].reverse().find((r) => r.statusText)?.statusText;
	return {
		kind: "process",
		key: `process-${rows[0]?.key ?? "empty"}`,
		...(turnActive ? { turnActive: true } : {}),
		rows,
		working,
		stages: stageRows.length,
		tools,
		subagents,
		categories,
		...(latestStage ? { latestStage } : {}),
		...(statusText ? { statusText } : {}),
		...(!working && (stoppedAfter || rows.some(isStoppedRow)) ? { stopped: true } : {}),
	};
}

/**
 * 把 buildChatRows 的行序列折成「结论行 + 过程段」。
 * 只有一条 metaGroup 且没有阶段说明的段保持原行（避免一行套一行）；纯子代理行（无工具/阶段）亦保持原行。
 */
export function groupProcessRows(rows: ChatRow[], activeTurn = false): ChatRowOrProcess[] {
	const out: ChatRowOrProcess[] = [];
	let pending: ChatRow[] = [];
	let pendingTurnActive = false;
	const normalizedRows = appendMissingAbortedEvents(uniqueSubagentRows(aggregateEvaporatedRows(rows)));
	const lastUserIndex = activeTurn
		? normalizedRows.findLastIndex((row) => row.kind === "message" && row.message.kind === "user")
		: -1;
	const flush = (next?: ChatRow) => {
		if (pending.length === 0) return;
		const stoppedAfter = isStoppedRow(next);
		const visible = pending.filter((row) => !isHiddenRouteRow(row));
		if (visible.length === 0 || visible.every(isSubagentRow)) {
			out.push(...pending);
		} else if (visible.length === 1 && visible[0]?.kind === "metaGroup" && !stoppedAfter) {
			out.push(...pending);
		} else {
			out.push(buildSegment(pending, stoppedAfter, pendingTurnActive));
		}
		pending = [];
		pendingTurnActive = false;
	};
	for (let index = 0; index < normalizedRows.length; index++) {
		const row = normalizedRows[index];
		if (!row) continue;
		if (isProcessRow(row)) {
			if (pending.length === 0) pendingTurnActive = activeTurn && index > lastUserIndex;
			pending.push(row);
			continue;
		}
		flush(row);
		out.push(row);
	}
	flush();
	return out;
}
