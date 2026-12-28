import type { RouteHint, SessionMessage, SubagentPanelRun } from "@drone/shared";
import { CAPABILITY_LOADED_TYPE, capabilityLoadedEntries } from "../session/custom-entries";
import {
	extractComputerUseAction,
	shouldPromptComputerUseInstall,
} from "../session-engine/mcp-managed-desktop";
import type { ChatMessage, SubagentHandoffSnapshot as Child, ProcessTraceStep as Step } from "./client-types";
import { resolveSessionCommentRefs, stripArtifactReviewCommentsBlock } from "./handlers/session-comments";
import { reconcilePersistedHandoffs } from "./handoff-reconcile";
import { capabilityStep, cleanTraceText as clean, recallSteps } from "./recall-steps";
import { isChildWakeupMarker, isReceiptMarker, resolveWakeupNotice } from "./receipt-projection";
import { replayReceiptsWithStore } from "./receipt-replay";
import type { ReceiptScope } from "./receipt-store";
import {
	extractStartedAtFromRun,
	formatSubagentTaskSummary,
	resolveSubagentRoleName,
} from "./subagent-snapshot";
import { formatRouteDetail, formatThinkingDetail, formatToolArgsSummary } from "./trace-detail";
import { attachTurnDeliverables } from "./turn-deliverables";
import { attachTurnInlineImages } from "./turn-inline-images";

export { capabilityStep, recallSteps };

const actions = new Map([
	["tool_search", "查找工具"],
	["capability_load", "展开能力"],
	["codemode", "执行代码"],
	["memory_save", "保存记忆"],
	["ask_user", "询问用户"],
	["bot_roster", "查看助手"],
	["research_plan", "研究计划"],
	["subagent", "委派子助手"],
	["subagent_status", "查看子任务"],
	["show_image", "展示图片"],
]);
function sourceStep(id: string, name: string, value: unknown): Step | undefined {
	if (!value || typeof value !== "object") return;
	const data = value as Record<string, unknown>;
	if (name === "memory_save") {
		const entry = data.entry as { name?: unknown } | undefined;
		const scope = data.layer;
		if (
			data.action === "read" &&
			typeof entry?.name === "string" &&
			(scope === "global" || scope === "project")
		)
			return {
				id,
				kind: "memory",
				status: "done",
				label: "召回记忆",
				sourceCount: 1,
				sources: [{ title: clean(entry.name), scope }],
			};
		if (data.action === "save" && typeof data.name === "string" && data.file)
			return { id, kind: "memory", status: "done", label: `已记住：${clean(data.name)}` };
	}
	const path = data.path;
	if (
		name === "research_read_knowledge" &&
		data.hash &&
		!data.missing &&
		typeof path === "string" &&
		/\.md$/iu.test(path) &&
		!/^(?:[\\/]|\w:)|\.\.|[\0\r\n]/.test(path) &&
		clean(path) === path
	) {
		const title =
			(typeof data.title === "string" && clean(data.title)) || path.split("/").pop()?.slice(0, -3) || "笔记";
		return {
			id,
			kind: "knowledge",
			status: "done",
			label: "读取知识库",
			sourceCount: 1,
			sources: [{ title, path }],
		};
	}
}
function replayDetails(tool: { name: string; details?: unknown; output: string }) {
	if (tool.details !== undefined) return tool.details;
	if (
		!["memory_save", "research_read_knowledge", "research_plan"].includes(tool.name.toLowerCase()) ||
		tool.output.length > 65536
	)
		return;
	try {
		return JSON.parse(tool.output) as unknown;
	} catch {
		return undefined;
	}
}
const asObj = (v: unknown) =>
	v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
function extractResearchPlanId(value: unknown): string | undefined {
	const rec = asObj(value);
	if (!rec) return;
	const plan = asObj(rec.plan);
	const snap = asObj(rec.snapshot);
	const candidates = [
		rec.planId,
		rec.plan_id,
		plan?.planId,
		plan?.plan_id,
		snap?.planId,
		asObj(snap?.plan)?.planId,
		asObj(rec.ticket)?.planId,
	];
	for (const raw of candidates) {
		const id = typeof raw === "string" ? raw.trim() : "";
		if (id && /^[\p{L}\p{N}_.:-]{1,80}$/u.test(id) && clean(id) === id) return id;
	}
}

export function toolStep(
	id: string,
	name: string,
	status: Step["status"],
	details?: unknown,
	args?: unknown,
): Step {
	const source = status === "done" && sourceStep(id, name, details);
	if (source) return source;
	const lower = name.toLowerCase();
	const kind = /memory|recall/.test(name)
		? "memory"
		: /knowledge|vault/.test(name)
			? "knowledge"
			: /subagent|delegate/.test(name)
				? "jev"
				: "tool";
	const fallbackLabel =
		kind === "memory"
			? "查询记忆"
			: kind === "knowledge"
				? "查询知识库"
				: kind === "jev"
					? "委派子助手"
					: /read/.test(name)
						? "读取文件"
						: /(?:^|[_-])(?:search|grep|find)(?:$|[_-])/i.test(name)
							? "检索资料"
							: /write|edit/.test(name)
								? "更新文件"
								: /bash|exec/.test(name)
									? "执行分析"
									: "调用研究工具";
	const label = actions.get(lower) ?? fallbackLabel;
	let argSummary = formatToolArgsSummary(name, args);
	if (lower === "research_plan" && !argSummary?.includes("planId=")) {
		const planId = extractResearchPlanId(details);
		if (planId) argSummary = argSummary ? `${argSummary} · planId=${planId}` : `planId=${planId}`;
	}
	const errorMsg = `${label}失败，请检查输入和访问权限。`;
	const detail = status === "error" ? (argSummary ? `${argSummary}\n${errorMsg}` : errorMsg) : argSummary;
	const cu = extractComputerUseAction(status, details);
	return { id, kind, label, status, ...(detail ? { detail } : {}), ...(cu ? { computerUseAction: cu } : {}) };
}
export function childSnapshot(
	id: string,
	bot: string,
	state: string,
	summary = "",
	task?: string,
	startedAt?: number,
): Child {
	const status = ["failed", "error", "cancelled", "aborted", "stopped_without_report"].includes(state)
		? "failed"
		: ["blocked", "needs_reply", "waiting_approval"].includes(state)
			? "blocked"
			: ["completed", "done"].includes(state)
				? "completed"
				: "running";
	const roleName = resolveSubagentRoleName(bot);
	const cleanSummary = clean(summary);
	const cleanTask = formatSubagentTaskSummary(task ? clean(task) : "", cleanSummary);
	return {
		childSessionId: id,
		botId: bot,
		roleName,
		title: roleName,
		...(cleanTask ? { task: cleanTask } : {}),
		...(startedAt !== undefined ? { startedAt } : {}),
		status,
		summary: cleanSummary,
		stepCount: 0,
		childMessages: [],
	};
}
export function panelSnapshot(run: SubagentPanelRun) {
	if (run.childSessionId)
		return childSnapshot(
			run.childSessionId,
			run.agent,
			run.status,
			run.content,
			run.task,
			extractStartedAtFromRun(run),
		);
}
export const modelError: Step = {
	id: "reply",
	kind: "tool",
	label: "回复失败",
	status: "error",
	detail: "模型未能完成回复，请检查模型连接和可用额度。",
};
export function modelErrorStep(rawMessage?: string): Step {
	if (typeof rawMessage === "string" && rawMessage) {
		if (/额度不足|quota|429|RESOURCE_EXHAUSTED|usage limit/i.test(rawMessage))
			return { ...modelError, detail: "当前模型额度已用尽或达到上限，请切换模型/账号或查看额度恢复时间。" };
		if (/尚未登录|授权已过期|401|sign in|credential/i.test(rawMessage))
			return { ...modelError, detail: "当前提供商授权已过期或未登录，请在设置页重新登录。" };
		if (/过长被截断|truncated_pi_tool|max[_ ]?tokens/i.test(rawMessage))
			return { ...modelError, detail: "单次工具调用内容过长被截断，请发「继续」让助手分段写入。" };
		if (/工具调用格式异常|invalid_pi_tool|malformed tool/i.test(rawMessage))
			return { ...modelError, detail: "模型返回的工具调用格式异常，请点「重试」或发「继续」恢复。" };
	}
	return modelError;
}
export function routing(route: RouteHint & { latencyMs?: number }, agentDir?: string, cwd?: string): Step {
	const durationMs =
		typeof route.latencyMs === "number" && Number.isFinite(route.latencyMs) && route.latencyMs >= 0
			? Math.round(route.latencyMs)
			: undefined;
	const install = Boolean(
		agentDir && route.domains.includes("external-apps") && shouldPromptComputerUseInstall(agentDir, cwd),
	);
	return {
		id: "route",
		kind: "jev",
		label: "任务分配",
		status: "done",
		domains: route.domains,
		detail: formatRouteDetail(route),
		...(durationMs !== undefined ? { durationMs } : {}),
		...(install ? { computerUseAction: "install" as const } : {}),
	};
}

// Replay only display-safe metadata. Never forward reasoning, arguments, tool
// output, private session files, raw error messages or supervisor requests.
function appendHandoffs(
	rows: ChatMessage[],
	message: Extract<SessionMessage, { role: "subagent" }>,
	id: string,
	createdAt: number,
) {
	for (const run of message.runs) {
		const child = run.childSessionId || run.panel?.childSessionId || run.sessionId;
		if (!child) continue;
		const snapshot = {
			runId: run.runId,
			...childSnapshot(
				child,
				run.botName || run.agent,
				run.lifecycleState || run.status,
				run.summary || run.panel?.content,
				run.task,
				createdAt,
			),
			stepCount: run.stepCount ?? 0,
			durationMs: run.durationMs,
		};
		snapshot.verdict = run.verdict;
		snapshot.revision = run.revision;
		snapshot.artifactCount = run.artifacts?.length ?? run.artifactPaths?.length;
		snapshot.checkCount = run.checksRun?.length;
		snapshot.failedChecks = run.checksRun?.filter((check) => check.status === "failed").length;
		const last = rows.find(
			(row) => row.subagentHandoff?.childSessionId === child && row.subagentHandoff.runId === run.runId,
		);
		if (last) last.subagentHandoff = snapshot;
		else
			rows.push({
				id: `${id}-${run.runId ?? child}`,
				role: "assistant",
				content: "",
				createdAt,
				subagentHandoff: snapshot,
			});
	}
}

function orderProcessSteps(steps: Step[]): Step[] {
	return [...steps.filter((s) => s.kind === "jev"), ...steps.filter((s) => s.kind !== "jev")];
}
function upsertStep(steps: Step[], step: Step): void {
	const idx = steps.findIndex((s) => s.id === step.id);
	if (idx >= 0) steps[idx] = step;
	else steps.push(step);
}
function hasNextVisibleAssistant(raw: SessionMessage[], index: number): boolean {
	const next = raw
		.slice(index + 1)
		.find(
			(item) =>
				!isReceiptMarker(item) &&
				!capabilityLoadedEntries.has(item) &&
				!(item.role === "assistant" && item.stopReason === "session_event" && !item.text.trim()),
		);
	return next?.role === "assistant" && !isChildWakeupMarker(next);
}
function applyCapabilityReplay(
	data: unknown,
	raw: SessionMessage[],
	index: number,
	rows: ChatMessage[],
	pending: Step[],
): void {
	const cap = capabilityStep({ customType: CAPABILITY_LOADED_TYPE, data });
	if (!cap) return;
	if (!hasNextVisibleAssistant(raw, index) && pending.length === 0) {
		for (let i = rows.length - 1; i >= 0; i -= 1) {
			const row = rows[i];
			if (!row || row.role === "user") break;
			if (row.role === "assistant" && !row.subagentHandoff) {
				const steps = [...(row.processSteps ?? [])];
				upsertStep(steps, cap);
				row.processSteps = orderProcessSteps(steps);
				return;
			}
		}
	}
	upsertStep(pending, cap);
}

export function mapSessionMessages(raw: SessionMessage[], agentDir?: string, scope?: ReceiptScope) {
	const commentRefsByIndex = resolveSessionCommentRefs(raw);
	const rows: ChatMessage[] = [];
	let pending: Step[] = [];
	for (const [index, m] of raw.entries()) {
		if (isReceiptMarker(m)) continue;
		if (capabilityLoadedEntries.has(m)) {
			applyCapabilityReplay(capabilityLoadedEntries.get(m), raw, index, rows, pending);
			continue;
		}
		const createdAt = m.timestamp ?? 0;
		const id = ("entryId" in m && m.entryId) || `msg_${index}_${createdAt}`;
		const wakeupNotice = resolveWakeupNotice(m);
		if (wakeupNotice) {
			rows.push({ id, role: "system", content: wakeupNotice, createdAt });
			continue;
		}
		if (m.role === "user") {
			const commentRefs = commentRefsByIndex.get(index);
			const content = stripArtifactReviewCommentsBlock(m.text);
			rows.push({ id, role: "user", content, createdAt, ...(commentRefs ? { commentRefs } : {}) });
			continue;
		}
		if (m.role === "subagent") {
			appendHandoffs(rows, m, id, createdAt);
			continue;
		}
		if (m.role !== "assistant") continue;
		if (m.route) pending.push(routing(m.route, agentDir, scope?.cwd));
		if (m.contextRecall) pending.push(...recallSteps(m.contextRecall));
		if (m.thinking) {
			const detail = formatThinkingDetail(m.thinking);
			pending.push({
				id: `${id}-thinking`,
				kind: "thinking",
				label: "思考过程",
				status: "done",
				...(detail ? { detail } : {}),
			});
		}
		for (const tool of m.tools ?? [])
			pending.push({
				...toolStep(tool.id, tool.name, tool.isError ? "error" : "done", replayDetails(tool), tool.args),
				durationMs: tool.endedAt && tool.startedAt ? Math.max(0, tool.endedAt - tool.startedAt) : undefined,
			});
		if (m.stopReason === "error") pending.push(modelErrorStep(m.errorMessage));
		if (!m.text.trim() && (hasNextVisibleAssistant(raw, index) || !pending.some((s) => s.status === "error")))
			continue;
		rows.push({
			id,
			role: "assistant",
			content: m.text,
			createdAt,
			...(pending.length ? { processSteps: orderProcessSteps(pending) } : {}),
		});
		pending = [];
	}
	if (pending.length && rows.length)
		rows.push({
			id: `pending-${rows.length}`,
			role: "assistant",
			createdAt: raw.at(-1)?.timestamp ?? 0,
			content: "",
			processSteps: orderProcessSteps(pending),
		});
	reconcilePersistedHandoffs(rows, agentDir, scope);
	return attachTurnInlineImages(
		attachTurnDeliverables(replayReceiptsWithStore(rows, raw, scope, agentDir), raw, scope?.cwd),
		raw,
		scope?.cwd,
	);
}
