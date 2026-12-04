import type { HandoffVerdict, SubagentRunUi } from "@drone/shared";
import type { ProcessStep } from "./process-model";

export interface ChainNode {
	id: string;
	runId: string;
	parentRunId?: string;
	from: string;
	to: string;
	round?: number;
	verdict?: HandoffVerdict;
	status: "running" | "done" | "error";
	handoffId?: string;
	task?: string;
	depth: number;
	stepId?: string;
}

function asVerdict(value: unknown): HandoffVerdict | undefined {
	return value === "pass" || value === "issue" || value === "blocked" ? value : undefined;
}

function asStatus(value: unknown, fallback: "running" | "done" | "error"): "running" | "done" | "error" {
	if (value === "running" || value === "active") return "running";
	if (value === "failed" || value === "error" || value === "aborted") return "error";
	if (value === "completed" || value === "done") return "done";
	return fallback;
}

function parseDetailItem(
	raw: Record<string, unknown>,
	fallbackStatus: "running" | "done" | "error",
	index: number,
	stepId?: string,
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
	return {
		id,
		runId: id,
		...(typeof raw.parentRunId === "string" && raw.parentRunId ? { parentRunId: raw.parentRunId } : {}),
		from: typeof raw.from === "string" && raw.from ? raw.from : "main",
		to: to ?? "subagent",
		...(typeof raw.round === "number" && raw.round > 0 ? { round: raw.round } : {}),
		...(asVerdict(raw.verdict) ? { verdict: asVerdict(raw.verdict) } : {}),
		status: asStatus(raw.status, fallbackStatus),
		...(typeof raw.handoffId === "string" && raw.handoffId ? { handoffId: raw.handoffId } : {}),
		...(typeof raw.task === "string" && raw.task ? { task: raw.task } : {}),
		...(stepId ? { stepId } : {}),
	};
}

/** 从单条 subagent 工具的 details 对象中提取扁平链式节点。 */
export function parseSubagentChainDetails(
	details: unknown,
	fallbackStatus: "running" | "done" | "error" = "done",
	stepId?: string,
): Omit<ChainNode, "depth">[] {
	if (!details || typeof details !== "object") return [];
	const obj = details as Record<string, unknown>;
	const rawList: unknown[] = Array.isArray(obj.results)
		? obj.results
		: Array.isArray(obj.runs)
			? obj.runs
			: [obj];
	const out: Omit<ChainNode, "depth">[] = [];
	rawList.forEach((entry, index) => {
		if (!entry || typeof entry !== "object") return;
		const parsed = parseDetailItem(entry as Record<string, unknown>, fallbackStatus, index, stepId);
		if (parsed) out.push(parsed);
	});
	return out;
}

/** 按 parentRunId 将扁平节点排列成带父子缩进深度的有序链式列表（DFS 序）。 */
export function orderChainNodes(rawNodes: readonly Omit<ChainNode, "depth">[]): ChainNode[] {
	if (!rawNodes.length) return [];
	const byId = new Map<string, Omit<ChainNode, "depth">>();
	for (const node of rawNodes) byId.set(node.runId, node);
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
		raw.push(...parseSubagentChainDetails(step.details, fallbackStatus, step.id));
	}
	return orderChainNodes(raw);
}

/** 从消息流的 SubagentRunUi 列表（含流式与历史）解析并合并链式轨迹。 */
export function extractChainNodesFromRuns(
	runs: readonly SubagentRunUi[],
	existing: readonly ChainNode[] = [],
): ChainNode[] {
	const raw: Omit<ChainNode, "depth">[] = existing.map(({ depth: _depth, ...rest }) => rest);
	runs.forEach((run, index) => {
		if (!run.runId && !run.from && !run.to && !run.verdict && !run.handoffId && !run.parentRunId) return;
		const id = run.runId ?? run.key ?? `run:${index}`;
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
			...(run.task ? { task: run.task } : {}),
		});
	});
	return orderChainNodes(raw);
}
