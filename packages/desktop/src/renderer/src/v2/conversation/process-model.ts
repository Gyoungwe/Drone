import {
	type ChatRow,
	categoryOf,
	DELIVER_TOOL,
	type DeliveredFile,
	type ProcessSegment,
	parseDeliveryArgs,
	type SubagentRunUi,
	summarizeToolArgs,
	type UIToolCall,
} from "@drone/shared";
import {
	type AcpPlanEntry,
	type AcpThinkingSegment,
	isRequestIdOnlyArgs,
	parseAcpThinking,
} from "./acp-thinking-parser";
import { type ChainNode, extractChainNodes, extractChainNodesFromRuns } from "./chain-trajectory";
import {
	type ContextStepMeta,
	contextToolTarget,
	jevStepsFromRows,
	knowledgeToolVerb,
	memoryToolVerb,
	recallStepsFromRows,
} from "./process-context-steps";

/**
 * 会话页过程模型（负责人 ProcessBlockWithSyncPanel 原型的数据层）：把一轮的过程段
 * （思考 + 工具调用 + 阶段说明）转成「步骤」，并推出进度、状态、标题与本轮产物。纯函数，不读全局。
 */

/** 步骤种类：Jev 路由 + 思考 / 记忆 / 知识库 / 连接器 / MCP / 技能 / 工具 / 插件 / Bot 联动 / 产物 */
export type StepKind =
	| "jev"
	| "thinking"
	| "memory"
	| "knowledge"
	| "connector"
	| "mcp"
	| "skill"
	| "tool"
	| "plugin"
	| "bot"
	| "artifact";
export type StepStatus = "active" | "done" | "error";
/** 标题用的动作键：非「工具」类按种类（记忆/知识库细分动作）；工具类按读 / 改 / 探索 / 搜索 / 联网 / 命令细分 */
export type StepVerb =
	| Exclude<StepKind, "tool">
	| "memoryRecall"
	| "memoryRead"
	| "memorySave"
	| "memoryForget"
	| "knowledgeRecall"
	| "knowledgeSearch"
	| "knowledgeRead"
	| "knowledgeWrite"
	| "read"
	| "edit"
	| "explore"
	| "search"
	| "fetch"
	| "bash"
	| "tool";

export interface ProcessStep {
	id: string;
	kind: StepKind;
	verb: StepVerb;
	/** 工具名（思考步骤为空） */
	tool: string;
	/** 作用对象：路径 / 命令 / 查询（等宽显示）；思考为首行摘要 */
	target: string;
	status: StepStatus;
	startedAt?: number;
	endedAt?: number;
	/** 详情正文：工具参数原文或思考全文 */
	detail: string;
	/** 工具输出（截断） */
	output: string;
	/** 结构化工具结果 details（如 subagent 链式轨迹） */
	details?: unknown;
	/** 预备上下文步骤（Jev 路由 / 首轮自动召回记忆与知识库）的结构化元数据 */
	contextMeta?: ContextStepMeta;
	/** ACP 结构化计划条目 */
	planEntries?: readonly AcpPlanEntry[];
}

export type RunState = "running" | "waiting" | "done" | "stopped" | "error";

export interface ProcessArtifact extends DeliveredFile {
	stepId: string;
	endedAt?: number;
}

export interface RunModel {
	steps: ProcessStep[];
	state: RunState;
	/** 0..1；运行中按「完成 + 一半进行中」/（已知步骤 + 1）估算，永不到 1；完成才到 1，停止 / 出错为实际完成比例 */
	progress: number;
	doneCount: number;
	/** 标题：等你定时的确认标题 / 运行中的实时状态或最新阶段说明 / 完成时的最新阶段说明 */
	headline?: string;
	artifacts: ProcessArtifact[];
	/** B2b：本轮 subagent 调用的父子链式轨迹 */
	chain?: ChainNode[];
	/** 本轮内嵌的子代理运行记录（单轮过程归并后在统一过程块下展示） */
	subagentRuns?: SubagentRunUi[];
	/** 本轮各子代理运行的完整返回输出（按 runId / key / agent 索引） */
	subagentOutputs?: Record<string, string>;
}

const OUTPUT_LIMIT = 1200;

/** 工具名 → 步骤种类（未知工具归「工具」） */
export function stepKindOf(name: string, args = ""): StepKind {
	const n = name.toLowerCase();
	if (n === "subagent") return "bot";
	if (n === DELIVER_TOOL) return "artifact";
	if (n.startsWith("mcp__") || n.startsWith("mcp_")) return "mcp";
	if (/memory|remember|recall/.test(n)) return "memory";
	if (/knowledge|obsidian|wiki/.test(n)) return "knowledge";
	if (n === "skill" || /skill\.md/i.test(args)) return "skill";
	if (/zotero|webdav|connector/.test(n)) return "connector";
	if (/[.:]/.test(n)) return "plugin";
	return "tool";
}

function verbOf(kind: StepKind, name: string, args = ""): StepVerb {
	if (kind === "memory") return memoryToolVerb(name, args);
	if (kind === "knowledge") return knowledgeToolVerb(name, args);
	if (kind !== "tool") return kind;
	const category = categoryOf(name);
	return category === "other" || category === "subagent" ? "tool" : category;
}

function toolStep(id: string, tool: UIToolCall): ProcessStep {
	const kind = stepKindOf(tool.name, tool.args);
	const isAcpPermission = tool.name.toLowerCase() === "antigravity_acp_permission";
	const target = isAcpPermission
		? "Antigravity 操作授权"
		: kind === "memory" || kind === "knowledge"
			? (contextToolTarget(kind, tool.args) ?? summarizeToolArgs(tool.args))
			: summarizeToolArgs(tool.args);
	const rawOutput = isAcpPermission ? tool.output.trim() : tool.output;
	return {
		id,
		kind,
		verb: verbOf(kind, tool.name, tool.args),
		tool: tool.name,
		target,
		status: tool.state === "running" ? "active" : tool.state,
		startedAt: tool.startedAt,
		endedAt: tool.endedAt,
		detail: isAcpPermission && isRequestIdOnlyArgs(tool.args) ? "" : tool.args,
		output: rawOutput.length > OUTPUT_LIMIT ? `${rawOutput.slice(0, OUTPUT_LIMIT)}…` : rawOutput,
		...(tool.details !== undefined ? { details: tool.details } : {}),
	};
}

function acpSegmentStep(
	id: string,
	seg: AcpThinkingSegment,
	active: boolean,
	at?: { start?: number; end?: number },
): ProcessStep {
	if (seg.kind === "thought") {
		return {
			id,
			kind: "thinking",
			verb: "thinking",
			tool: "",
			target: seg.summary,
			status: active ? "active" : "done",
			startedAt: at?.start,
			endedAt: at?.end,
			detail: seg.text,
			output: "",
		};
	}
	if (seg.kind === "acpTool") {
		const kind = stepKindOf(seg.name);
		return {
			id,
			kind,
			verb: verbOf(kind, seg.name),
			tool: seg.name,
			target: seg.title,
			status: active ? seg.status : seg.status === "active" ? "done" : seg.status,
			startedAt: at?.start,
			endedAt: at?.end,
			detail: seg.detail,
			output: "",
		};
	}
	const status: StepStatus = seg.entries.some((e) => e.status === "failed")
		? "error"
		: seg.entries.every((e) => e.status === "completed")
			? "done"
			: active
				? "active"
				: "done";
	return {
		id,
		kind: "thinking",
		verb: "thinking",
		tool: "",
		target: seg.summary,
		status,
		startedAt: at?.start,
		endedAt: at?.end,
		detail: "",
		output: "",
		planEntries: seg.entries,
	};
}

/** 折叠组 → 步骤：每段思考（含解析出的 ACP 工具/计划）与每次工具调用按序展开；正在进行的组里，最后一段没有工具跟随的思考算进行中 */
function stepsFromGroup(row: Extract<ChatRow, { kind: "metaGroup" }>): ProcessStep[] {
	const steps: ProcessStep[] = [];
	row.items.forEach((item, i) => {
		const last = i === row.items.length - 1;
		if (item.thinking.trim()) {
			const active = row.working && last && item.tools.length === 0;
			const at = { start: item.thinkingStartedAt, end: item.thinkingEndedAt };
			const segments = parseAcpThinking(
				item.thinking,
				item.tools.map((t) => t.name),
			);
			segments.forEach((seg, k) => {
				const stepId = k === 0 ? `${row.key}:t${i}` : `${row.key}:t${i}:${k}`;
				steps.push(acpSegmentStep(stepId, seg, active && k === segments.length - 1, at));
			});
		}
		item.tools.forEach((tool, j) => {
			steps.push(toolStep(`${row.key}:${i}:${tool.key || j}`, tool));
		});
	});
	return steps;
}

export function stepsFromRows(rows: readonly ChatRow[]): ProcessStep[] {
	const jevSteps = jevStepsFromRows(rows);
	const recallSteps = recallStepsFromRows(rows);
	const workSteps = rows.flatMap((row) => (row.kind === "metaGroup" ? stepsFromGroup(row) : []));
	return [...jevSteps, ...recallSteps, ...workSteps];
}

function subagentRunsFromRows(rows: readonly ChatRow[]): SubagentRunUi[] {
	return rows.flatMap((row) =>
		row.kind === "streamingSubagents"
			? row.runs
			: row.kind === "message" && row.message.kind === "subagent"
				? row.message.runs
				: [],
	);
}

function tailSubagentFailed(rows: readonly ChatRow[]): boolean {
	const last = rows.at(-1);
	if (!last) return false;
	const runs =
		last.kind === "streamingSubagents"
			? last.runs
			: last.kind === "message" && last.message.kind === "subagent"
				? last.message.runs
				: [];
	return runs.some((r) => r.status === "error");
}

function runState(
	segment: ProcessSegment,
	steps: ProcessStep[],
	subagentRuns: readonly SubagentRunUi[],
	waiting: boolean,
): RunState {
	if (segment.working) return waiting ? "waiting" : "running";
	if (segment.stopped) return "stopped";
	if (steps.at(-1)?.status === "error") return "error";
	if (tailSubagentFailed(segment.rows)) return "error";
	if (steps.length === 0 && subagentRuns.some((r) => r.status === "error")) return "error";
	return "done";
}

/**
 * 进度估算：完成 = 1；停止 / 出错 = 完成步数 / 全部步数（没跑完就不显示满格）；
 * 进行中 =（完成 + 0.5 × 进行中）/（已知步骤 + 1），上限 0.95
 */
export function estimateProgress(
	state: RunState,
	done: number,
	active: number,
	total = done + active,
): number {
	if (state === "done") return 1;
	if (state === "error" || state === "stopped") return total > 0 ? done / total : 0;
	return Math.min(0.95, (done + active * 0.5) / (done + active + 1));
}

function artifactsOf(steps: ProcessStep[]): ProcessArtifact[] {
	return steps
		.filter((s) => s.tool === DELIVER_TOOL && s.status === "done")
		.flatMap((s) =>
			parseDeliveryArgs(s.detail).map((file) => ({
				...file,
				stepId: s.id,
				...(s.endedAt === undefined ? {} : { endedAt: s.endedAt }),
			})),
		);
}

function cleanPreviewLine(line: string): string {
	return line
		.replace(/^#{1,6}\s+/, "")
		.replace(/^>\s*/, "")
		.replace(/^[-*+]\s+/, "")
		.replaceAll(/\*\*(.+?)\*\*/g, "$1")
		.replaceAll(/`([^`]+)`/g, "$1")
		.trim();
}

/** 从子 Bot 返回正文中提炼前 N 行关键结果摘要（去标题符与空行，用于悬停预览卡）。 */
export function extractSubagentPreviewLines(output?: string, statusText?: string, maxLines = 5): string[] {
	const raw = (output ?? "").trim();
	if (raw) {
		const lines = raw
			.split(/\r?\n/)
			.map(cleanPreviewLine)
			.filter((line) => line.length > 0 && !/^[-=_]{3,}$/.test(line));
		if (lines.length > 0) return lines.slice(0, maxLines);
	}
	const fallback = (statusText ?? "").trim();
	return fallback ? [fallback] : [];
}

/** 从子 Bot 返回正文或状态文案中提取单行核心结论（≤ 80 字）。 */
export function summarizeSubagentOutput(output?: string, statusText?: string): string {
	const first = extractSubagentPreviewLines(output, statusText, 1)[0] ?? "";
	if (!first) return "";
	const sentence = first.split(/[。！？!?](?:\s|$)/)[0]?.trim() || first;
	return sentence.length > 80 ? `${sentence.slice(0, 79)}…` : sentence;
}

function collectSubagentOutputs(
	steps: readonly ProcessStep[],
	runs: readonly SubagentRunUi[],
	chain: readonly ChainNode[],
): Record<string, string> {
	const out: Record<string, string> = {};
	for (const node of chain) {
		if (node.output?.trim()) {
			out[node.runId] = node.output;
			out[node.id] = node.output;
		}
	}
	const botSteps = steps.filter((step) => step.kind === "bot" && step.output.trim().length > 0);
	if (runs.length === 1 && botSteps.length === 1) {
		const [run] = runs;
		const [step] = botSteps;
		if (run && step && !run.summary && !out[run.runId ?? run.key]) {
			out[run.runId ?? run.key] = step.output;
		}
	}
	return out;
}

/**
 * 过程段 → 本轮模型。waitingTitle = 当前会话待你确认的事项标题（权限 / 提问），运行中有它即「等你定」。
 */
export function deriveRun(segment: ProcessSegment, waitingTitle?: string): RunModel {
	const steps = stepsFromRows(segment.rows);
	const subagentRuns = subagentRunsFromRows(segment.rows);
	const state = runState(segment, steps, subagentRuns, Boolean(waitingTitle));
	const doneCount = steps.filter((s) => s.status === "done").length;
	const active = steps.filter((s) => s.status === "active").length;
	const headline =
		state === "waiting"
			? waitingTitle
			: state === "running"
				? (segment.statusText ?? segment.latestStage?.text)
				: segment.latestStage?.text;
	const rawChain = extractChainNodesFromRuns(subagentRuns, extractChainNodes(steps), steps);
	const subagentOutputs = collectSubagentOutputs(steps, subagentRuns, rawChain);
	const chain = rawChain.map((node) => {
		const out = node.output || subagentOutputs[node.runId] || subagentOutputs[node.id];
		return out && out !== node.output ? { ...node, output: out } : node;
	});
	return {
		steps,
		state,
		progress: estimateProgress(state, doneCount, active, steps.length),
		doneCount,
		headline,
		artifacts: artifactsOf(steps),
		chain,
		...(subagentRuns.length > 0 ? { subagentRuns } : {}),
		...(Object.keys(subagentOutputs).length > 0 ? { subagentOutputs } : {}),
	};
}
