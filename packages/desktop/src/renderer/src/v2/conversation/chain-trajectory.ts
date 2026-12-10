import type { HandoffVerdict, SubagentRunUi, SubagentRunVerdict } from "@drone/shared";
import type { ProcessStep } from "./process-model";

export interface ChainNode {
	id: string;
	runId: string;
	parentRunId?: string;
	from: string;
	to: string;
	round?: number;
	verdict?: HandoffVerdict | SubagentRunVerdict;
	status: "running" | "done" | "error";
	handoffId?: string;
	task?: string;
	summary?: string;
	output?: string;
	sessionFile?: string;
	statusText?: string;
	currentAction?: string;
	stepCount?: number;
	startedAt?: number | string;
	lastActivityAt?: string;
	durationMs?: number;
	depth: number;
	stepId?: string;
}

export interface BotChainGroup {
	botId: string;
	count: number;
	latest: ChainNode;
	nodes: ChainNode[];
}

export function mergeSubagentRunsByRunId(runs: readonly SubagentRunUi[]): SubagentRunUi[] {
	const merged: SubagentRunUi[] = [];
	for (const run of runs) {
		const index = merged.findIndex((item) =>
			run.runId ? item.runId === run.runId || item.key === run.key : item.key === run.key,
		);
		if (index < 0) {
			merged.push(run);
			continue;
		}
		const previous = merged[index];
		if (!previous) continue;
		const activities = new Map(
			[...(previous.recentActivities ?? []), ...(run.recentActivities ?? [])].map((event) => [
				event.toolCallId ? `call:${event.toolCallId}` : `seq:${event.seq}`,
				event,
			]),
		);
		merged[index] = {
			...previous,
			...run,
			key: previous.key,
			...(previous.task && !run.task ? { task: previous.task } : {}),
			...(previous.brief && !run.brief ? { brief: previous.brief } : {}),
			...(activities.size
				? { recentActivities: [...activities.values()].sort((a, b) => a.seq - b.seq).slice(-12) }
				: {}),
		};
	}
	return merged;
}

function asVerdict(value: unknown): ChainNode["verdict"] {
	return value === "pass" ||
		value === "issue" ||
		value === "blocked" ||
		value === "revise" ||
		value === "fail"
		? value
		: undefined;
}

function asStatus(value: unknown, fallback: "running" | "done" | "error"): "running" | "done" | "error" {
	if (value === "running" || value === "active") return "running";
	if (value === "failed" || value === "error" || value === "aborted") return "error";
	if (value === "completed" || value === "done") return "done";
	return fallback;
}

function nonEmptyString(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function timestampOf(value: number | string | undefined): number {
	if (typeof value === "number" && Number.isFinite(value)) return value;
	if (typeof value === "string") return Date.parse(value);
	return Number.NaN;
}

function extractTaskFromRecord(record: Record<string, unknown>): string | undefined {
	const direct = nonEmptyString(record.task);
	if (direct) return direct;
	const briefStr = nonEmptyString(record.brief);
	if (briefStr) return briefStr;
	if (record.brief && typeof record.brief === "object") {
		const goal = nonEmptyString((record.brief as Record<string, unknown>).goal);
		if (goal) return goal;
	}
	return undefined;
}

function parseArgsObject(argsRaw: string | undefined): Record<string, unknown> | undefined {
	if (!argsRaw?.trim()) return undefined;
	try {
		const parsed: unknown = JSON.parse(argsRaw);
		return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : undefined;
	} catch {
		return undefined;
	}
}

function taskFromArgsObject(obj: Record<string, unknown> | undefined, index: number): string | undefined {
	if (!obj) return undefined;
	if (Array.isArray(obj.tasks)) {
		const entry = obj.tasks[index];
		return entry && typeof entry === "object"
			? extractTaskFromRecord(entry as Record<string, unknown>)
			: undefined;
	}
	// 单发派发只对应第 0 条结果；同一 details 里的其余条目（嵌套链路）不继承顶层任务，避免串单。
	return index === 0 ? extractTaskFromRecord(obj) : undefined;
}

/** 从 subagent 工具调用参数 JSON 中提取对应序号的派发任务说明（兼容 task / brief / brief.goal / tasks[i]）。 */
export function extractTaskFromSubagentArgs(argsRaw: string | undefined, index = 0): string | undefined {
	return taskFromArgsObject(parseArgsObject(argsRaw), index);
}

/** 按 bot 步骤顺序展开每次派发的任务说明（`tasks[]` 并行派发展开为多条），供 runs 列表按位置回填。 */
function flattenDispatchTasks(botSteps: readonly ProcessStep[]): (string | undefined)[] {
	return botSteps.flatMap((step) => {
		const obj = parseArgsObject(step.detail);
		const count = Array.isArray(obj?.tasks) ? obj.tasks.length : 1;
		return Array.from({ length: count }, (_, i) => taskFromArgsObject(obj, i));
	});
}

function parseDetailItem(
	raw: Record<string, unknown>,
	fallbackStatus: "running" | "done" | "error",
	index: number,
	stepId?: string,
	fallbackOutput?: string,
	stepArgs?: string,
): Omit<ChainNode, "depth"> | null {
	const to =
		typeof raw.to === "string" && raw.to
			? raw.to
			: typeof raw.agent === "string" && raw.agent
				? raw.agent
				: typeof raw.bot === "string" && raw.bot
					? raw.bot
					: null;
	const runId = typeof raw.runId === "string" && raw.runId ? raw.runId : null;
	if (!to && !runId) return null;
	const id = runId ?? `${stepId ?? "chain"}:${index}`;
	const output =
		typeof raw.output === "string" && raw.output.trim()
			? raw.output
			: typeof raw.result === "string" && raw.result.trim()
				? raw.result
				: fallbackOutput;
	const summary = typeof raw.summary === "string" && raw.summary.trim() ? raw.summary : undefined;
	const handoff =
		raw.handoff && typeof raw.handoff === "object" ? (raw.handoff as Record<string, unknown>) : undefined;
	const sessionFile =
		typeof raw.sessionFile === "string" && raw.sessionFile.trim() ? raw.sessionFile : undefined;
	const task = nonEmptyString(raw.task) ?? extractTaskFromSubagentArgs(stepArgs, index);
	return {
		id,
		runId: id,
		...(typeof raw.parentRunId === "string" && raw.parentRunId ? { parentRunId: raw.parentRunId } : {}),
		from: typeof raw.from === "string" && raw.from ? raw.from : "main",
		to: to ?? "subagent",
		...(typeof raw.round === "number" && raw.round > 0 ? { round: raw.round } : {}),
		...(asVerdict(raw.verdict ?? handoff?.verdict)
			? { verdict: asVerdict(raw.verdict ?? handoff?.verdict) }
			: {}),
		status: asStatus(raw.status, fallbackStatus),
		...(typeof raw.handoffId === "string" && raw.handoffId ? { handoffId: raw.handoffId } : {}),
		...(task ? { task } : {}),
		...(summary ? { summary } : {}),
		...(output ? { output } : {}),
		...(sessionFile ? { sessionFile } : {}),
		...(typeof raw.currentAction === "string" ? { currentAction: raw.currentAction } : {}),
		...(typeof raw.stepCount === "number" ? { stepCount: raw.stepCount } : {}),
		...(typeof raw.startedAt === "number" || typeof raw.startedAt === "string"
			? { startedAt: raw.startedAt }
			: {}),
		...(typeof raw.lastActivityAt === "string" ? { lastActivityAt: raw.lastActivityAt } : {}),
		...(typeof raw.durationMs === "number" ? { durationMs: raw.durationMs } : {}),
		...(stepId ? { stepId } : {}),
	};
}

/** 从单条 subagent 工具的 details 对象中提取扁平链式节点。 */
export function parseSubagentChainDetails(
	details: unknown,
	fallbackStatus: "running" | "done" | "error" = "done",
	stepId?: string,
	stepOutput?: string,
	stepArgs?: string,
): Omit<ChainNode, "depth">[] {
	if (!details || typeof details !== "object") return [];
	const obj = details as Record<string, unknown>;
	const rawList: unknown[] = Array.isArray(obj.results)
		? obj.results
		: Array.isArray(obj.runs)
			? obj.runs
			: [obj];
	const sharedOutput = rawList.length === 1 && stepOutput?.trim() ? stepOutput : undefined;
	const out: Omit<ChainNode, "depth">[] = [];
	rawList.forEach((entry, index) => {
		if (!entry || typeof entry !== "object") return;
		const parsed = parseDetailItem(
			entry as Record<string, unknown>,
			fallbackStatus,
			index,
			stepId,
			sharedOutput,
			stepArgs,
		);
		if (parsed) out.push(parsed);
	});
	return out;
}

function mergeRawNode(
	prev: Omit<ChainNode, "depth"> | undefined,
	next: Omit<ChainNode, "depth">,
): Omit<ChainNode, "depth"> {
	if (!prev) return next;
	return {
		...prev,
		...next,
		parentRunId: next.parentRunId ?? prev.parentRunId,
		round: next.round ?? prev.round,
		verdict: next.verdict ?? prev.verdict,
		handoffId: next.handoffId ?? prev.handoffId,
		task: next.task ?? prev.task,
		summary: next.summary ?? prev.summary,
		output: next.output ?? prev.output,
		sessionFile: next.sessionFile ?? prev.sessionFile,
		statusText: next.statusText ?? prev.statusText,
		currentAction: next.currentAction ?? prev.currentAction,
		stepCount: next.stepCount ?? prev.stepCount,
		startedAt: next.startedAt ?? prev.startedAt,
		lastActivityAt: next.lastActivityAt ?? prev.lastActivityAt,
		durationMs: next.durationMs ?? prev.durationMs,
		stepId: next.stepId ?? prev.stepId,
	};
}

/** 按 parentRunId 将扁平节点排列成带父子缩进深度的有序链式列表（DFS 序）。 */
export function orderChainNodes(rawNodes: readonly Omit<ChainNode, "depth">[]): ChainNode[] {
	if (!rawNodes.length) return [];
	const byId = new Map<string, Omit<ChainNode, "depth">>();
	for (const node of rawNodes) byId.set(node.runId, mergeRawNode(byId.get(node.runId), node));
	const children = new Map<string, Omit<ChainNode, "depth">[]>();
	const roots: Omit<ChainNode, "depth">[] = [];
	for (const node of byId.values()) {
		const parentId = node.parentRunId;
		if (parentId && parentId !== node.runId && byId.has(parentId)) {
			const list = children.get(parentId) ?? [];
			list.push(node);
			children.set(parentId, list);
		} else {
			roots.push(node);
		}
	}
	const ordered: ChainNode[] = [];
	const visited = new Set<string>();
	const visit = (node: Omit<ChainNode, "depth">, depth: number) => {
		if (visited.has(node.runId)) return;
		visited.add(node.runId);
		ordered.push({ ...node, depth: Math.min(depth, 4) });
		for (const child of children.get(node.runId) ?? []) visit(child, depth + 1);
	};
	for (const root of roots) visit(root, 0);
	for (const node of byId.values()) visit(node, 0);
	return ordered;
}

/** 从过程步骤列表解析链式轨迹。 */
export function extractChainNodes(steps: readonly ProcessStep[]): ChainNode[] {
	const raw: Omit<ChainNode, "depth">[] = [];
	for (const step of steps) {
		if (step.kind !== "bot") continue;
		const fallbackStatus = step.status === "active" ? "running" : step.status;
		raw.push(...parseSubagentChainDetails(step.details, fallbackStatus, step.id, step.output, step.detail));
	}
	return orderChainNodes(raw);
}

/** 从消息流的 SubagentRunUi 列表（含流式与历史）解析并合并链式轨迹。 */
export function extractChainNodesFromRuns(
	runs: readonly SubagentRunUi[],
	existing: readonly ChainNode[] = [],
	steps: readonly ProcessStep[] = [],
): ChainNode[] {
	const raw: Omit<ChainNode, "depth">[] = existing.map(({ depth: _depth, ...rest }) => rest);
	const knownTask = new Map(
		existing.flatMap((node) => (node.task ? [[node.runId, node.task] as const] : [])),
	);
	// 位置回填只在「顶层派发数 = 步骤展开出的任务数」时才可信；否则宁缺勿错（不串单）。
	const dispatchTasks = flattenDispatchTasks(steps.filter((s) => s.kind === "bot"));
	const topLevel = runs.filter((run) => !run.parentRunId);
	const positional = topLevel.length === dispatchTasks.length;
	runs.forEach((run, index) => {
		if (
			!run.runId &&
			!run.from &&
			!run.to &&
			!run.verdict &&
			!run.handoffId &&
			!run.parentRunId &&
			!run.agent
		)
			return;
		const id = run.runId ?? run.key ?? `run:${index}`;
		const topIndex = topLevel.indexOf(run);
		const fallbackTask =
			nonEmptyString(run.task) ??
			knownTask.get(id) ??
			(positional && topIndex >= 0 ? dispatchTasks[topIndex] : undefined);
		raw.push({
			id,
			runId: id,
			...(run.parentRunId ? { parentRunId: run.parentRunId } : {}),
			from: run.from ?? "main",
			to: run.to ?? run.agent,
			...(run.round ? { round: run.round } : {}),
			...(run.verdict ? { verdict: run.verdict } : {}),
			status: asStatus(run.status, "done"),
			...(run.handoffId ? { handoffId: run.handoffId } : {}),
			...(fallbackTask ? { task: fallbackTask } : {}),
			...(run.sessionFile ? { sessionFile: run.sessionFile } : {}),
			...(run.statusText ? { statusText: run.statusText } : {}),
			...(run.currentAction ? { currentAction: run.currentAction } : {}),
			...(run.summary ? { summary: run.summary } : {}),
			...(run.stepCount != null ? { stepCount: run.stepCount } : {}),
			...(run.startedAt != null ? { startedAt: run.startedAt } : {}),
			...(run.lastActivityAt ? { lastActivityAt: run.lastActivityAt } : {}),
			...(run.durationMs != null ? { durationMs: run.durationMs } : {}),
		});
	});
	return orderChainNodes(raw);
}

/** 按目标 Bot（`node.to`）聚合历次联动记录，保留调用次数、最新状态与按时间排列的每次运行记录。 */
export function groupChainNodesByBot(nodes: readonly ChainNode[]): BotChainGroup[] {
	const map = new Map<string, ChainNode[]>();
	const unique = new Map<string, ChainNode>();
	for (const [index, node] of nodes.entries()) {
		const key = node.runId || node.id || `run:${index}`;
		unique.set(key, { ...mergeRawNode(unique.get(key), node), depth: node.depth });
	}
	for (const node of unique.values()) {
		const list = map.get(node.to);
		if (list) list.push(node);
		else map.set(node.to, [node]);
	}
	return [...map.entries()].flatMap(([botId, list]) => {
		const active = list.filter((item) => item.status === "running");
		const candidates = active.length ? active : list;
		const first = candidates[0] ?? list.at(-1);
		if (!first) return [];
		const latest = candidates.slice(1).reduce((current, candidate) => {
			const currentTime = timestampOf(current.lastActivityAt ?? current.startedAt);
			const candidateTime = timestampOf(candidate.lastActivityAt ?? candidate.startedAt);
			if (!Number.isFinite(candidateTime)) return Number.isFinite(currentTime) ? current : candidate;
			return !Number.isFinite(currentTime) || candidateTime >= currentTime ? candidate : current;
		}, first);
		return latest ? [{ botId, count: list.length, latest, nodes: list }] : [];
	});
}
