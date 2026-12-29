import type { ProjectRemoteBinding } from "./remote-types.ts";
import type { SessionLiveActivity, TodoItem } from "./shared-types.ts";
import type {
	ApprovalScenario,
	ApproveActionOptionPayload,
	AskQuestionOption,
	AskQuestionRecommendation,
	AskRequestSource,
	ContextualApprovalOption,
	PermissionCredentialContext,
	PermissionResourceProposalContext,
} from "./types-approval.ts";
import type { ArtifactCommentRef } from "./types-comments.ts";
import type { ChatInlineImage } from "./types-inline-media.ts";
import type { UsageCleanupInput, UsageStatsQuery, UsageStatsReport } from "./types-usage.ts";

export type * from "./types-approval.ts";
export type * from "./types-inline-media.ts";

export type InsectId = "bee" | "dragonfly" | "beetle" | "mantis" | "ant" | "butterfly" | (string & {});

export type ConnectionState = "connecting" | "connected" | "reconnecting" | "revoked" | "disconnected";
export type MobileAccessMode = "readonly" | "collaborate";
export type PermissionDecision = "deny" | "once" | "session" | "always";
export type ApproveActionInput = PermissionDecision | ApproveActionOptionPayload;

export interface SessionsListFilter {
	readonly cwd?: string;
	readonly includeArchived?: boolean;
}

export interface OpsListJobsFilter {
	readonly projectDir?: string;
	readonly sessionId?: string;
	readonly hostId?: string;
	readonly includeGlobal?: boolean;
}

export interface OpsJobScopeOptions {
	readonly projectDir?: string;
}

export interface OpsProjectFilter {
	readonly projectDir?: string;
}

export interface SessionSummary {
	thinkingLevel?: string;
	id: string;
	title: string;
	cwd: string;
	botId: InsectId;
	updatedAt: number;
	messageCount: number;
	running: boolean;
	runStartedAt?: number;
	activeRunId?: string;
	archived?: boolean;
	readonly liveActivity?: SessionLiveActivity;
}

export type ComputerUseAction = "accessibility" | "screen-recording" | "install";

export interface ProcessTraceStep {
	readonly capability?: { kind: string; name: string; source: string; count: number };
	readonly domains?: readonly string[];
	readonly id?: string;
	readonly sourceCount?: number;
	readonly sources?: readonly { title: string; path?: string; scope?: "project" | "global" }[];
	readonly kind: "jev" | "thinking" | "tool" | "memory" | "knowledge";
	readonly label: string;
	readonly detail?: string;
	readonly durationMs?: number;
	readonly status: "running" | "done" | "error";
	readonly degradedToLexical?: boolean;
	readonly embeddingUnavailableReason?: string;
	readonly computerUseAction?: ComputerUseAction;
}

export interface SubBotReceiptArtifact {
	readonly path: string;
	readonly kind?: string;
	readonly summary?: string;
}

export type ScientificVerdict = "signal_detected" | "no_signal_detected" | "not_tested" | "not_applicable";

export interface SubBotReceipt {
	readonly receiptKey: string;
	readonly parentSessionId: string;
	readonly runId: string;
	readonly handoffId?: string;
	readonly dispatchId?: string;
	readonly parentMessageId?: string;
	readonly childSessionId: string;
	readonly botId: string;
	readonly botDisplayName: string;
	readonly revision: number;
	readonly createdAt: number;
	readonly outcome: "succeeded" | "failed" | "blocked" | "cancelled";
	readonly verdict?: string;
	readonly scientificVerdict?: ScientificVerdict;
	readonly subject?: string;
	readonly summary: string;
	readonly body?: string;
	readonly artifacts: readonly SubBotReceiptArtifact[];
	readonly isUnreported: boolean;
	readonly verification: "signed" | "unverified";
}

export interface SubagentHandoffSnapshot {
	receipt?: SubBotReceipt;
	runId?: string;
	task?: string;
	roleName?: string;
	currentStep?: string;
	startedAt?: number;
	verdict?: string;
	revision?: number;
	readOnly?: boolean;
	artifactCount?: number;
	checkCount?: number;
	failedChecks?: number;
	readonly childSessionId: string;
	readonly botId: InsectId;
	readonly title: string;
	readonly status: "running" | "blocked" | "completed" | "failed";
	readonly summary: string;
	readonly stepCount: number;
	readonly durationMs?: number;
	readonly childMessages: readonly ChatMessage[];
}

export type DeliverableKind =
	| "document"
	| "report"
	| "figure"
	| "table"
	| "data"
	| "script"
	| "notebook"
	| "other";

export interface DeliveredArtifact {
	readonly path: string;
	readonly relativePath?: string;
	readonly title: string;
	readonly description?: string;
	readonly bytes?: number;
	readonly ext?: string;
	readonly kind?: DeliverableKind;
	readonly primary?: boolean;
	readonly source: "deliver_files" | "subbot_receipt";
	readonly exists: boolean;
	readonly review?: { readonly independent: boolean };
	readonly toolCallId?: string;
}

export interface ChatMessage {
	id: string;
	role: "user" | "assistant" | "system";
	content: string;
	createdAt: number;
	botId?: InsectId;
	tokens?: number;
	durationMs?: number;
	costUsd?: number;
	processSteps?: readonly ProcessTraceStep[];
	subagentHandoff?: SubagentHandoffSnapshot;
	readonly deliverables?: readonly DeliveredArtifact[];
	readonly images?: readonly ChatInlineImage[];
	readonly commentRefs?: readonly ArtifactCommentRef[];
	stage?: {
		phase: "running" | "done" | "error";
		label: string;
	};
}

export interface ContextBreakdownItem {
	readonly id: string;
	readonly label: string;
	readonly tokens: number;
	readonly kind?: string;
}

export interface ContextBreakdownSegment {
	readonly key: "system" | "tools" | "skills" | "history" | "files" | "memory";
	readonly labelZh: string;
	readonly labelEn: string;
	readonly tokens: number;
	readonly ratio: number;
	readonly itemCount?: number;
	readonly items?: readonly ContextBreakdownItem[];
}

export interface ContextUsageSnapshot {
	usedTokens: number;
	maxTokens: number;
	ratio: number;
	readonly breakdown?: readonly ContextBreakdownSegment[];
}

export interface AskQuestionItem {
	id: string;
	prompt: string;
	options: readonly AskQuestionOption[];
	multiSelect?: boolean;
	recommendation?: AskQuestionRecommendation;
	allowCustomText?: boolean;
}

export interface AskRequest {
	requestId: string;
	sessionId: string;
	title: string;
	kind?: "clarification" | "authorization";
	source?: AskRequestSource;
	questions: readonly AskQuestionItem[];
}

export interface PermissionRequest {
	requestId: string;
	sessionId: string;
	action: string;
	subject: string;
	risk: "low" | "medium" | "high";
	sessionOnly?: boolean;
	explicit?: boolean;
	sessionScope?: "ssh-host-routine";
	notes?: string;
	readonly scenario?: ApprovalScenario;
	readonly intentSummary?: string;
	readonly options?: readonly ContextualApprovalOption[];
	readonly allowDenyFeedback?: boolean;
	readonly credentialContext?: PermissionCredentialContext;
	readonly resourceProposalContext?: PermissionResourceProposalContext;
}

export interface SessionDetail {
	meta: SessionSummary;
	messages: readonly ChatMessage[];
	context: ContextUsageSnapshot;
	todos?: TodoItem[];
	pendingAsk?: AskRequest;
	pendingAsks?: AskRequest[];
	pendingPermissions?: PermissionRequest[];
	pendingPermission?: PermissionRequest;
}

export interface WorkspaceEntry {
	path: string;
	name: string;
	kind: "file" | "dir";
	size?: number;
}

export interface WorkspaceSearchFileEntry {
	readonly path: string;
	readonly name: string;
	readonly size: number;
}

export interface NshRpcV041Methods {
	"workspace.searchFiles": (
		cwd: string,
		query: string,
		limit?: number,
	) => Promise<WorkspaceSearchFileEntry[]>;
	"settings.getUsageStats": (input?: UsageStatsQuery) => Promise<UsageStatsReport>;
	"settings.cleanupIdleCapability": (
		input: UsageCleanupInput,
	) => Promise<UsageCleanupInput & { ok: boolean }>;
}

export interface FileDiffPreview {
	path: string;
	before: string;
	after: string;
	unifiedDiff: string;
}

export interface KnowledgeNode {
	id: string;
	path: string;
	title: string;
	kind: "folder" | "note";
	tags?: readonly string[];
	children?: readonly KnowledgeNode[];
}

export interface KnowledgeDocument {
	path: string;
	title: string;
	content: string;
	updatedAt: number;
	tags: readonly string[];
}

export interface KnowledgeVaultInfo {
	readonly id: string;
	readonly name: string;
	readonly path: string;
	readonly noteCount: number;
	readonly active: boolean;
}

export interface KnowledgeTidyReport {
	readonly checkedFiles: number;
	readonly issuesFound: number;
	readonly fixedCount: number;
	readonly summary: string;
}

export interface BaseLiteratureRecord {
	id: string;
	title: string;
	authors: string;
	journal: string;
	year: number;
	doi: string;
	verification: "verified" | "pending" | "conflict";
	abstractZh: string;
	abstractEn: string;
	previewKind: "pdf" | "html";
	previewPath: string;
	category?: string;
}

export interface InstitutionLoginStatus {
	readonly loggedIn: boolean;
	readonly institution?: string;
	readonly accountHint?: string;
}

export interface ProjectGoal {
	id: string;
	title: string;
	done: boolean;
}

export interface ProjectRunBatch {
	readonly id: string;
	readonly title: string;
	readonly status: "running" | "done" | "failed";
	readonly updatedAt: string;
	readonly summary: string;
}

export interface SlashCommandInfo {
	readonly name: string;
	readonly description: string;
	readonly source: "builtin" | "extension" | "skill" | "prompt";
	readonly argumentHint?: string;
}

export interface ProjectSpace {
	id: string;
	name: string;
	cwd: string;
	trusted: boolean;
	sessionCount: number;
	goals?: readonly ProjectGoal[];
	background?: string;
	archived?: boolean;
	recentBatches?: readonly ProjectRunBatch[];
	readonly remoteBinding?: ProjectRemoteBinding;
}
