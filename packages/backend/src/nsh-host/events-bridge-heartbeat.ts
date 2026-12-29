import {
	type ModelWaitEvent,
	routeHintDisplay,
	type SessionEvent,
	type ComputeJob as SharedComputeJob,
} from "@drone/shared";
import { getHostPluginSecurityContext } from "../plugins/session-skill-env";
import { modelErrorStep, routing, toolStep } from "./conversation-trace";
import { sanitizeErrorMessage } from "./hardening";
import {
	formatReasoningFallbackDetail,
	messageHasThinkingBlock,
	readReasoningTokens,
	type ThinkingTraceState,
} from "./trace-detail";
import type { ComputeJob, DroneEvent, ProcessTraceStep, SubagentHandoffSnapshot } from "./types";

export const TOOL_UPDATE_THROTTLE_MS = 1500;
const MAX_SUMMARY_LENGTH = 140;
const MAX_RAW_PARTIAL_CHARS = 8192;
const ANSI_ESCAPE_RE = new RegExp(`${String.fromCharCode(0x1b)}\\[[0-9;?]*[ -/]*[@-~]`, "g");
const FORMAT_CHAR_RE = /\p{Cf}/gu;
const LOCAL_PATH_RE = /(?:[A-Za-z]:[\\/]|\/(?:Users|home|private|tmp)\/)[^\s]+/gi;
const SECRET_ASSIGNMENT_RE =
	/(\b(?:password|passwd|secret|token|api[_-]?key|access[_-]?key|authorization)\s*[:=]\s*)[^\s,;]+/gi;

function stripControlChars(text: string): string {
	let out = "";
	for (let i = 0; i < text.length; i++) {
		const code = text.charCodeAt(i);
		out += code < 0x20 || (code >= 0x7f && code <= 0x9f) ? " " : text[i];
	}
	return out.replaceAll(FORMAT_CHAR_RE, "");
}

export type BridgeTraceEvent = DroneEvent & {
	messageId?: string;
	steps?: ProcessTraceStep[];
	handoff?: SubagentHandoffSnapshot;
};

function mapJobState(state: string): ComputeJob["state"] {
	if (state === "queued" || state === "pending") return "queued";
	if (state === "running") return "running";
	if (state === "succeeded" || state === "completed") return "succeeded";
	if (state === "cancelled" || state === "canceled") return "cancelled";
	return "failed";
}

export function mapSharedComputeJob(job: SharedComputeJob): ComputeJob {
	const elapsedSec = job.startedAt
		? Math.max(
				0,
				Math.floor(
					((job.finishedAt ? Date.parse(job.finishedAt) : Date.now()) - Date.parse(job.startedAt)) / 1000,
				),
			)
		: 0;
	const progress = job.progress;
	return {
		id: job.id,
		hostId: job.hostId,
		sessionId: job.sessionId,
		...(job.projectDir ? { projectDir: job.projectDir } : {}),
		started: job.startedAt ? Date.parse(job.startedAt) : undefined,
		finished: job.finishedAt ? Date.parse(job.finishedAt) : undefined,
		exitCode: job.exitCode,
		name: job.label ?? job.id,
		state: mapJobState(String(job.state)),
		progress: progress?.totalTasks
			? Math.round((100 * (progress.completedTasks ?? 0)) / progress.totalTasks)
			: job.state === "succeeded"
				? 100
				: 0,
		elapsed: elapsedSec > 0 ? `${Math.floor(elapsedSec / 60)}m ${elapsedSec % 60}s` : "0s",
		logSnippet: job.publicSummary,
	};
}

export function makeTraceEvent(
	sessionId: string,
	messageId: string,
	steps: ProcessTraceStep[],
	handoff?: SubagentHandoffSnapshot,
): BridgeTraceEvent {
	return {
		type: "tool_stage",
		sessionId,
		messageId,
		steps,
		handoff,
		stage: steps[0]?.label ?? handoff?.roleName ?? handoff?.title ?? "子助手",
		phase:
			steps[0]?.status ??
			(handoff?.status === "completed" ? "done" : handoff?.status === "failed" ? "error" : "running"),
	};
}

interface ToolUpdateThrottleEntry {
	at: number;
	summary: string;
}

export function makeStageHeartbeat(
	sessionId: string,
	messageId: string,
	stage: string,
	phase: "running" | "done" | "error",
): BridgeTraceEvent {
	return { type: "tool_stage", sessionId, messageId, stage, phase };
}

export function readRouteLatencyMs(message: unknown): number | undefined {
	if (!message || typeof message !== "object") return undefined;
	const details = (message as { details?: unknown }).details;
	if (!details || typeof details !== "object") return undefined;
	const latencyMs = (details as { latencyMs?: unknown }).latencyMs;
	if (typeof latencyMs !== "number" || !Number.isFinite(latencyMs) || latencyMs < 0) return undefined;
	return Math.round(latencyMs);
}

export function routeHintStep(message: unknown, agentDir?: string, cwd?: string): ProcessTraceStep | null {
	const hint = routeHintDisplay(message);
	if (!hint) return null;
	const latencyMs = readRouteLatencyMs(message);
	return routing({ ...hint.route, ...(latencyMs !== undefined ? { latencyMs } : {}) }, agentDir, cwd);
}

export function mapMessageEndStep(
	sessionId: string,
	messageId: string,
	blockId: number,
	message: Extract<SessionEvent, { type: "message_end" }>["message"],
	thinking: ThinkingTraceState,
	agentDir?: string,
	cwd?: string,
): ProcessTraceStep | null {
	const routeStep = routeHintStep(message, agentDir, cwd);
	if (routeStep) return routeStep;
	if (message.role === "assistant" && message.stopReason === "error")
		return modelErrorStep(message.errorMessage);
	if (
		message.role === "assistant" &&
		!thinking.hasBlock.has(sessionId) &&
		!messageHasThinkingBlock(message)
	) {
		const reasoning = readReasoningTokens(message);
		if (reasoning > 0)
			return {
				id: `think-usage-${messageId}-${blockId}`,
				kind: "thinking",
				label: "深度思考",
				status: "done",
				detail: formatReasoningFallbackDetail(reasoning),
			};
	}
	return null;
}

function extractPartialText(partialResult: unknown): string {
	if (typeof partialResult === "string") return partialResult.slice(0, MAX_RAW_PARTIAL_CHARS);
	const content = (partialResult as { content?: unknown } | null | undefined)?.content;
	if (!Array.isArray(content)) return "";
	let out = "";
	for (const block of content) {
		if (block && typeof block === "object" && (block as { type?: unknown }).type === "text") {
			out += String((block as { text?: unknown }).text ?? "");
			if (out.length >= MAX_RAW_PARTIAL_CHARS) return out.slice(0, MAX_RAW_PARTIAL_CHARS);
		}
	}
	return out;
}

function firstNonEmptyLine(raw: string): string {
	const stripped = raw.slice(0, MAX_RAW_PARTIAL_CHARS).replaceAll(ANSI_ESCAPE_RE, "");
	for (const line of stripped.split(/\r?\n|\r/)) {
		const trimmed = line.trim();
		if (trimmed) return trimmed;
	}
	return "";
}

export function sanitizeHeartbeatText(
	raw: string,
	maxLen = MAX_SUMMARY_LENGTH,
	redactor?: { redactString(input: string): string },
): string | undefined {
	const preRedacted = redactor ? redactor.redactString(raw) : raw;
	const line = firstNonEmptyLine(preRedacted);
	if (!line) return undefined;
	const redacted = stripControlChars(
		sanitizeErrorMessage(line)
			.replaceAll(SECRET_ASSIGNMENT_RE, "$1[REDACTED]")
			.replaceAll(LOCAL_PATH_RE, "[本地路径]"),
	)
		.replaceAll(/\s{2,}/g, " ")
		.trim();
	if (!redacted) return undefined;
	return redacted.length > maxLen ? `${redacted.slice(0, maxLen - 1).trimEnd()}…` : redacted;
}

/** Tracks per-session streaming heartbeats, retry status, and throttled tool progress updates. */
export class SessionHeartbeatTracker {
	private readonly waitingEmitted = new Set<string>();
	private readonly toolUpdates = new Map<string, ToolUpdateThrottleEntry>();
	private readonly throttleMs: number;
	private readonly now: () => number;
	private readonly agentDir?: string;

	constructor(options: { throttleMs?: number; now?: () => number; agentDir?: string } = {}) {
		this.throttleMs = options.throttleMs ?? TOOL_UPDATE_THROTTLE_MS;
		this.now = options.now ?? (() => Date.now());
		this.agentDir = options.agentDir;
	}

	private activeRedactor(): { redactString(input: string): string } | undefined {
		return this.agentDir ? getHostPluginSecurityContext(this.agentDir)?.redactor : undefined;
	}

	mapModelWait(sessionId: string, messageId: string, event: ModelWaitEvent): BridgeTraceEvent {
		switch (event.status) {
			case "waiting":
				return makeStageHeartbeat(sessionId, messageId, "等待模型响应（已静默 >60s）", "running");
			case "resumed":
				return makeStageHeartbeat(sessionId, messageId, "模型已恢复响应", "running");
			case "stopping":
				return makeStageHeartbeat(sessionId, messageId, "模型响应超时，正在中止…", "running");
			case "timed-out":
				return makeStageHeartbeat(sessionId, messageId, "等待模型响应超时，请重试", "error");
			case "stop-failed": {
				const detail = event.errorMessage
					? sanitizeHeartbeatText(event.errorMessage, MAX_SUMMARY_LENGTH, this.activeRedactor())
					: undefined;
				return makeStageHeartbeat(sessionId, messageId, detail || "模型响应超时且中止失败，请重试", "error");
			}
		}
	}

	mapAutoRetry(
		sessionId: string,
		messageId: string,
		event: Extract<SessionEvent, { type: "auto_retry_start" | "auto_retry_end" }>,
	): BridgeTraceEvent | null {
		if (event.type === "auto_retry_start") {
			const rawAttempt = (event as { attempt?: unknown }).attempt;
			const rawMax = (event as { maxAttempts?: unknown }).maxAttempts;
			const attempt = typeof rawAttempt === "number" && Number.isFinite(rawAttempt) ? rawAttempt : 1;
			const max = typeof rawMax === "number" && Number.isFinite(rawMax) ? rawMax : attempt;
			return makeStageHeartbeat(
				sessionId,
				messageId,
				`连接中断，正在自动重试 (${attempt}/${max})…`,
				"running",
			);
		}
		const success = (event as { success?: unknown }).success === true;
		if (success) {
			return makeStageHeartbeat(sessionId, messageId, "连接已恢复，等待模型响应…", "running");
		}
		const rawError = (event as { finalError?: unknown }).finalError;
		const finalError =
			typeof rawError === "string"
				? sanitizeHeartbeatText(rawError, MAX_SUMMARY_LENGTH, this.activeRedactor())
				: undefined;
		return makeStageHeartbeat(sessionId, messageId, finalError || "连接中断，自动重试失败，请重试", "error");
	}

	mapToolExecutionUpdate(
		sessionId: string,
		messageId: string,
		event: Extract<SessionEvent, { type: "tool_execution_update" }>,
		cachedArgs?: unknown,
	): BridgeTraceEvent | null {
		const rawText = extractPartialText((event as { partialResult?: unknown }).partialResult);
		const summary = sanitizeHeartbeatText(rawText, MAX_SUMMARY_LENGTH, this.activeRedactor());
		if (!summary) return null;
		const key = `${sessionId}\0${event.toolCallId}`;
		const prev = this.toolUpdates.get(key);
		const now = this.now();
		if (prev && (prev.summary === summary || now - prev.at < this.throttleMs)) return null;
		this.toolUpdates.set(key, { at: now, summary });
		const base = toolStep(event.toolCallId, event.toolName, "running", undefined, cachedArgs);
		const detail = base.detail ? `${base.detail}\n${summary}` : summary;
		const step: ProcessTraceStep = { ...base, detail };
		return {
			type: "tool_stage",
			sessionId,
			messageId,
			steps: [step],
			stage: step.label,
			phase: "running",
		};
	}

	onToolExecutionEnd(sessionId: string, toolCallId: string): void {
		this.toolUpdates.delete(`${sessionId}\0${toolCallId}`);
		this.waitingEmitted.delete(sessionId);
	}

	onTurnOrAssistantStart(sessionId: string, messageId: string): BridgeTraceEvent | null {
		if (this.waitingEmitted.has(sessionId)) return null;
		this.waitingEmitted.add(sessionId);
		return makeStageHeartbeat(sessionId, messageId, "等待模型响应…", "running");
	}

	mapEvent(
		sessionId: string,
		messageId: string,
		event: SessionEvent,
		argsByCall?: ReadonlyMap<string, unknown>,
	): BridgeTraceEvent | null {
		if (event.type === "model_wait") return this.mapModelWait(sessionId, messageId, event);
		if (event.type === "auto_retry_start" || event.type === "auto_retry_end")
			return this.mapAutoRetry(sessionId, messageId, event);
		if (
			event.type === "agent_start" ||
			event.type === "turn_start" ||
			(event.type === "message_start" && event.message.role === "assistant")
		)
			return this.onTurnOrAssistantStart(sessionId, messageId);
		if (event.type === "tool_execution_update")
			return this.mapToolExecutionUpdate(sessionId, messageId, event, argsByCall?.get(event.toolCallId));
		return null;
	}

	clear(sessionId: string): void {
		this.waitingEmitted.delete(sessionId);
		const prefix = `${sessionId}\0`;
		for (const key of this.toolUpdates.keys()) {
			if (key.startsWith(prefix)) this.toolUpdates.delete(key);
		}
	}
}
