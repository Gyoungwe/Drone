import type { SessionEvent, SubagentPanelRun } from "@drone/shared";
import type { SubagentHandoffSnapshot } from "./client-types";

const MAX_TASK_CHARS = 48;

const ROLE_NAME_BY_BOT_ID: Readonly<Record<string, string>> = {
	literature: "文献助手",
	butterfly: "文献助手",
	review: "审稿助手",
	reviewer: "审稿助手",
	mantis: "审稿助手",
	analysis: "分析助手",
	analyst: "分析助手",
	compute: "分析助手",
	ant: "分析助手",
	knowledge: "知识助手",
	notes: "知识助手",
	beetle: "知识助手",
	main: "主助手",
	bee: "主助手",
};

export function resolveSubagentRoleName(botId: string, fallbackName?: string): string {
	const key = botId.trim().toLowerCase();
	if (key && ROLE_NAME_BY_BOT_ID[key]) return ROLE_NAME_BY_BOT_ID[key];
	const cleanFallback = fallbackName?.trim() ?? "";
	if (cleanFallback && cleanFallback !== "子助手") {
		const fallbackMapped = ROLE_NAME_BY_BOT_ID[cleanFallback.toLowerCase()];
		return fallbackMapped ?? cleanFallback;
	}
	const cleanBot = botId.trim();
	return cleanBot && cleanBot !== "子助手" ? cleanBot : "子助手";
}

export function formatSubagentTaskSummary(rawTask?: string, fallbackSummary?: string): string {
	const candidate = (rawTask?.trim() ? rawTask : fallbackSummary?.trim() ? fallbackSummary : "").trim();
	if (!candidate) return "";
	const singleLine = candidate
		.replaceAll(/[\r\n\0]+/gu, " ")
		.replaceAll(/\s+/gu, " ")
		.replace(/^[#*\-\d.)\s]+/u, "")
		.trim();
	if (!singleLine) return "";
	const firstSentence = singleLine.split(/(?<=[。！？!?])\s+|\.\s+/u)[0]?.trim() ?? singleLine;
	if (firstSentence.length <= MAX_TASK_CHARS) return firstSentence;
	return `${firstSentence.slice(0, MAX_TASK_CHARS - 1).trimEnd()}…`;
}

export interface TrackedSubagentEntry {
	parentSessionId: string;
	snapshot: SubagentHandoffSnapshot;
}

const MAX_TRACKED_SUBAGENTS = 200;

export class SubagentSnapshotTracker {
	private readonly byChild = new Map<string, TrackedSubagentEntry>();

	private pruneIfNeeded(): void {
		if (this.byChild.size <= MAX_TRACKED_SUBAGENTS) return;
		for (const [key, entry] of this.byChild) {
			if (entry.snapshot.status !== "running") {
				this.byChild.delete(key);
				if (this.byChild.size <= MAX_TRACKED_SUBAGENTS) return;
			}
		}
	}

	hasChild(sessionId: string): boolean {
		return this.byChild.has(sessionId);
	}

	upsert(parentSessionId: string, incoming: SubagentHandoffSnapshot): SubagentHandoffSnapshot {
		const prev = this.byChild.get(incoming.childSessionId)?.snapshot;
		if (incoming.receipt) {
			if (
				prev?.receipt &&
				prev.receipt.receiptKey === incoming.receipt.receiptKey &&
				incoming.receipt.revision < prev.receipt.revision
			) {
				return prev;
			}
			this.byChild.set(incoming.childSessionId, { parentSessionId, snapshot: incoming });
			this.pruneIfNeeded();
			return incoming;
		}
		const roleName = resolveSubagentRoleName(
			incoming.botId,
			incoming.roleName ?? incoming.title ?? prev?.roleName,
		);
		const task =
			formatSubagentTaskSummary(incoming.task) || prev?.task || formatSubagentTaskSummary(incoming.summary);
		const startedAt = incoming.startedAt ?? prev?.startedAt ?? Date.now();
		const currentStep =
			incoming.status === "running" ? (incoming.currentStep ?? prev?.currentStep) : undefined;
		const merged: SubagentHandoffSnapshot = {
			...prev,
			...incoming,
			roleName,
			title: roleName,
			...(task ? { task } : {}),
			startedAt,
			stepCount: Math.max(prev?.stepCount ?? 0, incoming.stepCount),
			...(currentStep ? { currentStep } : { currentStep: undefined }),
		};
		if (!merged.currentStep) delete merged.currentStep;
		this.byChild.set(incoming.childSessionId, { parentSessionId, snapshot: merged });
		this.pruneIfNeeded();
		return merged;
	}

	applyChildEvent(
		childSessionId: string,
		event: SessionEvent,
	): { parentSessionId: string; snapshot: SubagentHandoffSnapshot } | null {
		const entry = this.byChild.get(childSessionId);
		if (entry?.snapshot.status !== "running") return null;
		let nextStep: string | undefined;
		let stepDelta = 0;
		if (event.type === "tool_execution_start") {
			nextStep = `正在调用 ${event.toolName}…`;
			stepDelta = 1;
		} else if (
			event.type === "message_update" &&
			(event.assistantMessageEvent.type === "thinking_start" ||
				event.assistantMessageEvent.type === "thinking_delta")
		) {
			if (entry.snapshot.currentStep === "正在思考…") return null;
			nextStep = "正在思考…";
		} else if (event.type === "agent_end") {
			if (!entry.snapshot.currentStep) return null;
			const updated: SubagentHandoffSnapshot = { ...entry.snapshot };
			delete updated.currentStep;
			entry.snapshot = updated;
			return { parentSessionId: entry.parentSessionId, snapshot: updated };
		} else {
			return null;
		}
		const updated: SubagentHandoffSnapshot = {
			...entry.snapshot,
			status: entry.snapshot.status === "running" ? "running" : entry.snapshot.status,
			stepCount: entry.snapshot.stepCount + stepDelta,
			currentStep: nextStep,
		};
		entry.snapshot = updated;
		return { parentSessionId: entry.parentSessionId, snapshot: updated };
	}
}

export function extractStartedAtFromRun(
	run: Partial<SubagentPanelRun> & { startedAt?: unknown },
): number | undefined {
	if (typeof run.startedAt === "number" && Number.isFinite(run.startedAt)) return run.startedAt;
	if (typeof run.startedAt === "string") {
		const parsed = Date.parse(run.startedAt);
		if (Number.isFinite(parsed)) return parsed;
	}
	return undefined;
}

export function buildLifecycleSnapshot(
	event: Extract<SessionEvent, { type: "subagent_lifecycle" }>,
	base: SubagentHandoffSnapshot,
): SubagentHandoffSnapshot {
	if ("receiptSnapshot" in event && event.receiptSnapshot)
		return event.receiptSnapshot as SubagentHandoffSnapshot;
	return {
		runId: event.runId,
		...base,
		revision: event.revision,
		verdict: event.verdict,
		readOnly: !event.resumable && event.lifecycleState !== "running",
		artifactCount: event.artifacts?.length,
		checkCount: event.checksRun?.length,
		failedChecks: event.checksRun?.filter((check) => check.status === "failed").length,
	};
}

export function buildChildSessionSnapshot(params: {
	readonly sessionId: string;
	readonly botId: string;
	readonly name?: string;
	readonly readOnly?: boolean;
	readonly running: boolean;
	readonly childMessages: SubagentHandoffSnapshot["childMessages"];
}): SubagentHandoffSnapshot {
	const roleName = resolveSubagentRoleName(params.botId, params.name);
	const firstUserMsg = params.childMessages.find((m) => m.role === "user")?.content;
	const summary = params.childMessages.at(-1)?.content.slice(0, 240) ?? "";
	const task = formatSubagentTaskSummary(firstUserMsg, summary);
	const startedAt = params.childMessages[0]?.createdAt;
	return {
		childSessionId: params.sessionId,
		botId: params.botId,
		roleName,
		readOnly: params.readOnly,
		title: roleName,
		...(task ? { task } : {}),
		...(startedAt !== undefined ? { startedAt } : {}),
		status: params.running ? "running" : "completed",
		summary,
		stepCount: params.childMessages.reduce((n, m) => n + (m.processSteps?.length || 1), 0),
		childMessages: params.childMessages,
	};
}
