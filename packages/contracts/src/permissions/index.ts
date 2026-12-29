import { createHmac } from "node:crypto";
import { join } from "node:path";
import type {
	ApprovalScenario,
	ApproveActionOptionPayload,
	ContextualApprovalOption,
	ContextualDecisionEffect,
	PermissionCredentialConsumer,
	PermissionCredentialContext,
	PermissionResourceProposalContext,
	ResourceProposalApplyReceipt,
	ResourceProposalFailedItemDto,
	ResourceProposalReceiptEvent,
	ResourceProposalType,
	ResourceSourceOrigin,
} from "../nsh-protocol/types-approval.ts";
import type { PermissionMode } from "./config.ts";
import type { McpToolPolicyMeta } from "./mcp-policy.ts";
import { matchTextFor } from "./pattern.ts";

export * from "./bash-chain.ts";
export * from "./case-fold.ts";
export * from "./command-words.ts";
export * from "./config.ts";
export * from "./download-exec.ts";
export * from "./irreversible.ts";
export * from "./mcp-policy.ts";
export * from "./pattern.ts";
export * from "./taint-tier.ts";
export type {
	ApprovalScenario,
	ApproveActionOptionPayload,
	ContextualApprovalOption,
	ContextualDecisionEffect,
	PermissionCredentialConsumer,
	PermissionCredentialContext,
	PermissionResourceProposalContext,
	ResourceProposalApplyReceipt,
	ResourceProposalFailedItemDto,
	ResourceProposalReceiptEvent,
	ResourceProposalType,
	ResourceSourceOrigin,
};
export interface PermissionAuditEntry {
	/** ISO 时间 */
	t: string;
	/** 会话 id（ctx.sessionManager 可达时标注；跨会话追溯用 cwd+时间亦够定位） */
	sessionId?: string;
	/** toolName（bash/edit/write/...） */
	tool: string;
	/** default 档下本会被如何处置 */
	action: "ask" | "deny";
	/** 匹配文本：bash=命中段，路径工具=resolve 后绝对路径（截断 500 字符，不脱敏——留痕即意义） */
	text: string;
	/** 会话项目根 */
	cwd?: string;
	/** 边界类触发来源（规则 ask/deny 无此字段） */
	boundary?: "outside-write" | "outside-read" | "temporary";
}

export function permissionAuditPath(agentDir: string): string {
	return join(agentDir, "drone", "permission-audit.jsonl");
}

export type PermissionRequestKind = "path" | "command" | "bot-definition" | "other";

export interface PermissionContextualOutcome {
	readonly requestId?: string;
	readonly allowed: boolean;
	readonly optionId?: string;
	readonly effect?: ContextualDecisionEffect;
	readonly feedback?: string;
	readonly extraConsumerIds?: readonly string[];
}

export interface PermissionRequestMeta {
	kind: PermissionRequestKind;
	explicit?: boolean;
	sessionOnly?: boolean;
	scenario?: ApprovalScenario;
	intentSummary?: string;
	options?: readonly ContextualApprovalOption[];
	allowDenyFeedback?: boolean;
	credentialContext?: PermissionCredentialContext;
	resourceProposalContext?: PermissionResourceProposalContext;
	mcpServer?: string;
	mcpTool?: string;
	mcpReadOnly?: boolean;
	irreversible?: boolean;
	protectedWrite?: boolean;
	projectName?: string;
	/** In-process non-wire callback receiving contextual selection or user deny feedback. */
	onContextualOutcome?: (outcome: PermissionContextualOutcome) => void;
}

export type PermissionConfirm = (
	title: string,
	message: string,
	meta?: PermissionRequestMeta,
) => Promise<boolean>;

export interface PermissionEventBus {
	on(channel: string, handler: (data: unknown) => void): () => void;
	emit(channel: string, data: unknown): void;
}

/** Host pushes live mode changes to the permission gate on this topic. */
export const PERMISSION_MODE_CHANNEL = "drone:permission.mode/v1";
/** Permission gate queries initial mode / host-managed ownership synchronously on session start. */
export const PERMISSION_STATE_CHANNEL = "drone:permission.state/v1";
/** Session entry type used by `/mode` in standalone Pi. */
export const PERMISSION_MODE_ENTRY = "drone-permission-mode-v1";

export type PermissionModeInput = PermissionMode | "auto" | "strict";

export interface PermissionModeState {
	mode: PermissionMode;
	manualProjectEdits: boolean;
	irreversibleMode?: PermissionMode;
	/** True when the Drone host owns the inline permission gate for this session. */
	managedByHost?: boolean;
	/** Host HMAC proof bound to `PermissionStateRequest.challenge` (never forgeable over `pi.events`). */
	hostProof?: string;
}

export interface PermissionStateRequest {
	v: 1;
	sessionId?: string;
	/** Per-query random nonce that the real host permission gate signs to prove ownership. */
	challenge?: string;
	answer(state: Partial<PermissionModeState>): void;
}

export interface PermissionModeEvent {
	v: 1;
	sessionId?: string;
	mode?: PermissionModeInput;
	manualProjectEdits?: boolean;
	irreversibleMode?: PermissionMode;
}

/** 门控求值所依据的文本：有匹配文本的工具只看它；没有的（自定义工具）用户看到的是整份输入 */
export function evaluatedText(toolName: string, input: Record<string, unknown>): string {
	return matchTextFor(toolName, input) ?? JSON.stringify(input);
}

export type PermissionModeRef = { current: PermissionMode; manualProjectEdits?: boolean };
export const HOST_GATE_SECRET_KEY = "@gyoungwe/drone-harness/host-permission-secret@1";

export function signHostGateChallenge(secret: Buffer, challenge: string, sessionId?: string): string {
	return createHmac("sha256", secret)
		.update(`${sessionId ?? ""}\0${challenge}`)
		.digest("hex");
}

export const EVALUATE_PERMISSION = "pi-harness:evaluate-permission/v1";
export const CONFIRM_PERMISSION = "pi-harness:confirm-permission/v1";
export interface EvaluatePermission<Event, Context> {
	event: Event;
	ctx: Context;
	agentDir: string;
	projectRoot: string | null;
	mode: PermissionMode;
	manualProjectEdits: boolean;
	irreversibleMode: PermissionMode;
	interactive: boolean;
	mcpToolMeta?: McpToolPolicyMeta;
}
export type PermissionResult = { block: boolean; reason: string } | undefined;

export const AUDIT_MAX_BYTES = 1024 * 1024;
export function auditTail(content: string) {
	const tail = content.slice(-512 * 1024);
	return tail.slice(tail.indexOf("\n") + 1);
}
