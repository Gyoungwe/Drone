import type { ContextBreakdown, ContextSegmentText } from "./context-breakdown";
import type { LoadedResources } from "./loaded-resources";
import type { PendingQueueItem, QueueActionInput, QueueActionResult } from "./pending-queue";
import type { PromptIds } from "./run-state";
import type {
	AvailableModel,
	ContextUsageInfo,
	CreateSessionOptions,
	ImageInput,
	SessionEventEnvelope,
	SessionMessage,
	SessionMeta,
	SlashCommandInfo,
} from "./session";
import type { TodoItem } from "./todo";

/**
 * Prompt preflight receipt: tells the caller whether this input owns an agent run.
 *
 * NOT a running-state authority. SDK events (agent_start/agent_end/agent_settled)
 * own agentActive; this ack can resolve *after* agent_settled on a fast completion.
 */
export type PromptReceipt = ({ kind: "agent" } | { kind: "queued" } | { kind: "command" }) & {
	/** P14 Optimistic：回执原样带回客户端生成的 id */
	clientMessageId?: string;
	assistantMessageId?: string;
};

export interface SessionsMethodsApi {
	createSession(options: CreateSessionOptions): Promise<SessionMeta>;
	listSessions(cwd?: string): Promise<SessionMeta[]>;
	listAllSessions(): Promise<SessionMeta[]>;
	listSubagentSessions(parentSessionId?: string): Promise<SessionMeta[]>;
	openSubagentSession(sessionId: string): Promise<SessionMeta>;
	sendSubagentMessage(
		parentSessionId: string,
		childSessionId: string,
		message: string,
		mode: "steer" | "followUp",
	): Promise<PromptReceipt>;
	stopSubagentSession(parentSessionId: string, childSessionId: string): Promise<void>;
	openSession(filePath: string): Promise<SessionMeta>;
	closeSession(sessionId: string): Promise<void>;
	deleteSession(sessionId: string, sessionFile?: string): Promise<void>;
	moveSessionToProject(
		sessionId: string,
		sessionFile: string,
		targetCwd: string,
	): Promise<{ sessionFile: string }>;
	prompt(sessionId: string, text: string, images?: ImageInput[], ids?: PromptIds): Promise<PromptReceipt>;
	command(sessionId: string, name: string, args?: string): Promise<PromptReceipt>;
	abort(sessionId: string): Promise<void>;
	retry(sessionId: string, requestId: string, expectedUserTimestamp?: number): Promise<PromptReceipt>;
	setModel(sessionId: string, provider: string, modelId: string): Promise<void>;
	setThinkingLevel(sessionId: string, level: string): Promise<void>;
	compact(sessionId: string, customInstructions?: string): Promise<void>;
	getContextUsage(sessionId: string): Promise<ContextUsageInfo | null>;
	getContextBreakdown(sessionId: string): Promise<ContextBreakdown>;
	getContextSegment(sessionId: string, segmentId: string): Promise<ContextSegmentText>;
	clearQueue(sessionId: string): Promise<{ steering: string[]; followUp: string[] }>;
	getFollowUpMessages(sessionId: string): Promise<string[]>;
	getPendingQueue(sessionId: string): Promise<PendingQueueItem[]>;
	queueAction(input: QueueActionInput): Promise<QueueActionResult>;
	listSlashCommands(sessionId: string): Promise<SlashCommandInfo[]>;
	listSlashCommandsForCwd(cwd?: string): Promise<SlashCommandInfo[]>;
	setSessionName(sessionId: string, name: string): Promise<void>;
	exportSession(sessionId: string, format: "html" | "jsonl"): Promise<string>;
	forkSession(sessionId: string, ref: { entryId?: string; text?: string }): Promise<SessionMeta>;
	recallMessage(
		sessionId: string,
		ref: { entryId?: string; text?: string; timestamp?: number },
	): Promise<{ text: string; images: ImageInput[] }>;
	getLoadedResources(sessionId: string): Promise<LoadedResources>;
	getSessionMessages(sessionId: string): Promise<SessionMessage[]>;
	peekSubagentMessages(filePath: string): Promise<SessionMessage[]>;
	steerSubagent(sessionId: string, message: string, mode?: "steer" | "followUp"): Promise<void>;
	replySubagentSupervisor(sessionId: string, requestId: string, message: string): Promise<void>;
	getTodos(sessionId: string): Promise<TodoItem[]>;
	listModels(): Promise<AvailableModel[]>;
	listProjectFiles(cwd?: string): Promise<string[]>;
	ensureProjectTrust(cwd: string): Promise<boolean>;
	archiveSession(sessionId: string): Promise<void>;
	unarchiveSession(sessionId: string): Promise<void>;
	listArchivedSessionIds(): Promise<string[]>;
}

/** Session service API surface (methods-only by default; desktop variant adds `onEvent`). */
export type SessionsApi<Surface extends "methods" | "desktop" = "methods"> = Surface extends "desktop"
	? SessionsMethodsApi & { onEvent(cb: (event: SessionEventEnvelope) => void): () => void }
	: SessionsMethodsApi;

/** Shared argument tuple aliases for session service methods. */
export type SessionsSchemaTypes = {
	createSession: [options: CreateSessionOptions];
	listSessions: [] | [cwd: string];
	listAllSessions: [];
	listSubagentSessions: [] | [parentSessionId: string];
	openSubagentSession: [sessionId: string];
	sendSubagentMessage: [
		parentSessionId: string,
		childSessionId: string,
		message: string,
		mode: "steer" | "followUp",
	];
	stopSubagentSession: [parentSessionId: string, childSessionId: string];
	openSession: [filePath: string];
	closeSession: [sessionId: string];
	deleteSession: [sessionId: string] | [sessionId: string, sessionFile: string];
	moveSessionToProject: [sessionId: string, sessionFile: string, targetCwd: string];
	prompt:
		| [sessionId: string, text: string]
		| [sessionId: string, text: string, images: ImageInput[]]
		| [sessionId: string, text: string, images: ImageInput[], ids: PromptIds];
	command: [sessionId: string, name: string] | [sessionId: string, name: string, args: string];
	abort: [sessionId: string];
	retry:
		| [sessionId: string, requestId: string]
		| [sessionId: string, requestId: string, expectedUserTimestamp: number];
	setModel: [sessionId: string, provider: string, modelId: string];
	setThinkingLevel: [sessionId: string, level: string];
	compact: [sessionId: string] | [sessionId: string, customInstructions: string];
	getContextUsage: [sessionId: string];
	getContextBreakdown: [sessionId: string];
	getContextSegment: [sessionId: string, segmentId: string];
	clearQueue: [sessionId: string];
	getFollowUpMessages: [sessionId: string];
	getPendingQueue: [sessionId: string];
	queueAction: [input: QueueActionInput];
	listSlashCommands: [sessionId: string];
	listSlashCommandsForCwd: [] | [cwd: string];
	setSessionName: [sessionId: string, name: string];
	exportSession: [sessionId: string, format: "html" | "jsonl"];
	forkSession: [sessionId: string, ref: { entryId?: string; text?: string }];
	recallMessage: [sessionId: string, ref: { entryId?: string; text?: string; timestamp?: number }];
	getLoadedResources: [sessionId: string];
	getSessionMessages: [sessionId: string];
	peekSubagentMessages: [filePath: string];
	steerSubagent:
		| [sessionId: string, message: string]
		| [sessionId: string, message: string, mode: "steer" | "followUp"];
	replySubagentSupervisor: [sessionId: string, requestId: string, message: string];
	getTodos: [sessionId: string];
	listModels: [];
	listProjectFiles: [] | [cwd: string];
	ensureProjectTrust: [cwd: string];
	archiveSession: [sessionId: string];
	unarchiveSession: [sessionId: string];
	listArchivedSessionIds: [];
};
