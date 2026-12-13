import type { LocalLayaStatusView } from "@drone/shared";
import type { BackendServices } from "../create-backend";
import type { ProjectSpaceService } from "../project/project-space";

import type {
	AskRequest,
	LiteratureRecord as BaseLiteratureRecord,
	ConnectionState,
	InsectId,
	MobileAccessMode,
	PermissionDecision,
	PermissionRequest,
} from "./client-types";

export * from "./client-types";

export interface LiteratureSuggestedMetadata {
	title?: string;
	authors?: string;
	journal?: string;
	year?: number;
	doi?: string;
	abstractEn?: string;
	abstractZh?: string;
}

export interface LiteratureRecord extends BaseLiteratureRecord {
	managedPath?: string;
	sourcePath?: string;
	sha256?: string;
	pageCount?: number;
	lastPage?: number;
	suggestedMetadata?: LiteratureSuggestedMetadata;
}

export interface LiteratureOutlineItem {
	title: string;
	page: number;
	level: number;
}

export interface LiteratureSearchHit {
	page: number;
	snippet: string;
	matchCount: number;
}

export interface LiteratureCitation {
	page?: number;
	label: string;
	snippet?: string;
}

export interface LiteratureAskTurn {
	role: "user" | "assistant";
	text: string;
}

export interface LiteratureAskOptions {
	passage?: string;
	page?: number;
	history?: readonly LiteratureAskTurn[];
}

export interface LiteratureUpdatePatch {
	title?: string;
	authors?: string;
	journal?: string;
	year?: number;
	category?: string;
	doi?: string;
	abstractZh?: string;
	abstractEn?: string;
	verification?: "verified" | "pending" | "conflict";
	lastPage?: number;
}

export interface LiteratureExcerptPayload {
	title?: string;
	quote?: string;
	translation?: string;
	qaSummary?: string;
	page?: number;
	tags?: readonly string[];
}

export interface LiteraturePreviewResult {
	html: string;
	pages: number;
	pageCount: number;
	text?: string;
}
export interface StatusBarItem {
	readonly id: string;
	readonly align: "left" | "right";
	readonly label: string;
	readonly detail?: string;
	readonly tone?: "neutral" | "ok" | "working" | "warn" | "err";
}

export interface AccountQuotaProviderItem {
	readonly provider?: string;
	readonly accountName: string;
	readonly tier?: string;
	readonly fiveHourRemainingPct: number;
	readonly sevenDayRemainingPct: number;
}

export interface AccountQuotaSnapshot {
	accountName: string;
	fiveHourRemainingPct: number;
	sevenDayRemainingPct: number;
	provider?: string;
	tier?: string;
	providers?: readonly AccountQuotaProviderItem[];
}

export interface MemoryItem {
	id: string;
	scope: "project" | "global";
	title: string;
	content: string;
	projectCwd?: string;
	updatedAt: number;
}

export interface MemoryProposal {
	id: string;
	sourcePath: string;
	sourceSessionTitle?: string;
	title: string;
	summary: string;
	suggestedScope: "project" | "global";
	status: "pending" | "accepted" | "dismissed";
}

export interface ResolveProposalOptions {
	readonly projectCwd?: string;
	readonly editedTitle?: string;
	readonly editedContent?: string;
}

export interface KnowledgeRelationItem {
	readonly path: string;
	readonly title: string;
	readonly tags: readonly string[];
	readonly sharedTags?: readonly string[];
}

export interface KnowledgeRelations {
	readonly path: string;
	readonly backlinks: readonly KnowledgeRelationItem[];
	readonly related: readonly KnowledgeRelationItem[];
}

export interface KnowledgeProposal {
	id: string;
	proposalHash: string;
	title: string;
	targetPath: string;
	summary: string;
	kind: "create" | "update";
	sourceProjectCwd?: string;
	sourceProjectName?: string;
	sourceSessionTitle?: string;
	modelReviewSummary?: string;
	diffPreview?: string;
	createdAt: string;
	status: "pending" | "applied" | "rejected";
}

export interface KnowledgeProposalPreview {
	id: string;
	proposalHash: string;
	title: string;
	targetPath: string;
	diffPreview: string;
	proposedMarkdown: string;
	currentMarkdown?: string;
	modelReviewSummary?: string;
	warnings?: string[];
}

export interface ResolveKnowledgeProposalOptions {
	readonly proposalHash?: string;
	readonly projectCwd?: string;
}

export interface KnowledgeProposalResolution {
	id: string;
	status: "applied" | "rejected";
	targetPath?: string;
}

export interface BuiltinExtensionInfo {
	source: string;
	id: string;
	name: string;
	version: string;
	description: string;
	enabled: boolean;
}

export interface LocalExtensionEntry {
	source: string;
	id: string;
	path: string;
	label: string;
	enabled: boolean;
	loadedAt: number;
}

export interface ComputeHost {
	id: string;
	label: string;
	address: string;
	scheduler: "slurm" | "ssh";
	online: boolean;
	cpuUsage: number;
	memUsage: number;
}

export interface ComputeJob {
	sessionId?: string;
	started?: number;
	finished?: number;
	exitCode?: number;
	cwd?: string;
	id: string;
	hostId: string;
	name: string;
	state: "queued" | "running" | "succeeded" | "failed" | "cancelled";
	progress: number;
	elapsed: string;
	command?: string;
	logSnippet?: string;
}

export interface BotRunRecord {
	readonly id: string;
	readonly title: string;
	readonly taskTitle?: string;
	readonly status: "running" | "done" | "failed" | "queued";
	readonly startedAt?: string;
	readonly finishedAt?: string;
	readonly durationMs?: number;
	readonly durationText?: string;
	readonly summary?: string;
}

export interface BotHandoffRecord {
	readonly id: string;
	readonly peerBotId?: string;
	readonly peerName: string;
	readonly direction: "in" | "out";
	readonly title: string;
	readonly status: string;
	readonly summary?: string;
	readonly updatedAt?: string;
	readonly toBotId?: InsectId;
	readonly at?: string;
}

export interface BotSquadronMember {
	model: string | null;
	modelFallback: boolean;
	id: InsectId;
	nameZh: string;
	nameEn: string;
	role: string;
	status: "idle" | "running" | "blocked";
	progressText: string;
	handoffSummary?: string;
	soulContent?: string;
	memoryContent?: string;
	recentRuns?: readonly BotRunRecord[];
	handoffs?: readonly BotHandoffRecord[];
}

export interface ScheduleRunRecord {
	readonly id: string;
	readonly startedAt: string;
	readonly finishedAt?: string;
	readonly outcome: "passed" | "failed" | "running";
	readonly summary?: string;
}

export interface ScheduleEntry {
	id: string;
	botId: InsectId;
	title: string;
	task?: string;
	rhythm: string;
	enabled: boolean;
	nextRunAt: string;
	lastRunAt?: string;
	lastOutcome?: "passed" | "failed" | "running" | "idle";
	recentRuns?: readonly ScheduleRunRecord[];
}

export interface ModelInfo {
	providerName: string;
	provider: string;
	id: string;
	label: string;
	contextWindow: number;
	enabled?: boolean;
	supportsVision?: boolean;
}

export interface ProviderAuthInfo {
	readonly provider: string;
	readonly label: string;
	readonly authKind: "oauth" | "api-key";
	readonly connected: boolean;
	readonly accountHint?: string;
}

export interface SkillCatalogEntry {
	readonly id: string;
	readonly repo: string;
	readonly name: string;
	readonly version: string;
	readonly summarySource: "original" | "generated" | "zh";
	readonly summaryZh: string;
	readonly summaryEn: string;
	readonly detailMarkdown: string;
	readonly updatable?: boolean;
}

export interface IntegrationToggleEntry {
	readonly id: string;
	readonly kind: "mcp" | "acp";
	readonly name: string;
	readonly detail: string;
	readonly enabled: boolean;
	readonly version?: string;
	readonly binaryPath?: string;
	readonly fullPermission?: boolean;
	readonly fullPermissions?: boolean;
	readonly toolRouting?: boolean;
	readonly available?: boolean;
	readonly transport?: "https" | "stdio";
	readonly url?: string;
	readonly command?: string;
	readonly args?: readonly string[];
	readonly routeCapabilities?: readonly string[];
}

export interface FastBrainStatus {
	installed: boolean;
	mode: "local" | "jev" | null;
	keySet: boolean;
	model?: string;
	availableModels?: string[];
	latencyMs?: number;
	localLaya?: LocalLayaStatusView;
}

export interface DroneSettingsSnapshot {
	language: "zh" | "en";
	defaultModel: string;
	autoCompact: boolean;
	permissionMode: "default" | "full";
	fastBrainEnabled?: boolean;
	fastBrainModel?: string;
	fastBrainLatencyMs?: number;
	translationModel?: string;
	webdavUrl?: string;
	webdavEnabled?: boolean;
	webdavUsername?: string;
	webdavPasswordSet?: boolean;
}

export interface MobileLinkDevice {
	id: string;
	name: string;
	lastSeenAt?: string;
	online: boolean;
}

export interface MobileLinkStatus {
	enabled: boolean;
	connectedDevices: number;
	accessMode: MobileAccessMode;
	gatewayOrigin?: string;
	pairingCode?: string;
	pairingUrl?: string;
	devices?: MobileLinkDevice[];
}

export type DroneEvent =
	| { type: "context_evaporated"; sessionId: string; count: number }
	| { type: "stream_delta"; sessionId: string; messageId: string; delta: string; done?: boolean }
	| {
			type: "tool_stage";
			sessionId: string;
			stage: string;
			phase: "running" | "done" | "error";
			progress?: number;
	  }
	| { type: "ask_request"; request: AskRequest }
	| { type: "ask_resolved"; sessionId: string; requestId: string }
	| { type: "permission_request"; request: PermissionRequest }
	| { type: "permission_resolved"; requestId: string; decision: PermissionDecision }
	| { type: "job_updated"; job: ComputeJob }
	| { type: "connection_state"; state: ConnectionState; detail?: string }
	| { type: "access_mode"; mode: MobileAccessMode }
	| { type: "local_laya_progress"; status: LocalLayaStatusView };

export class NshHostError extends Error {
	constructor(
		readonly code: string,
		message: string,
	) {
		super(message);
		this.name = "NshHostError";
	}
}

export type HostCallInvoker = (method: string, args: unknown[], timeoutMs?: number) => Promise<unknown>;

export type RpcHandler = (...args: unknown[]) => Promise<unknown> | unknown;

export interface NshHostContext {
	readonly onClose?: (callback: () => void) => void;
	readonly backend: Partial<BackendServices>;
	readonly extensionRoots?: readonly string[];
	readonly projectSpace?: ProjectSpaceService;
	readonly activateVault?: (path: string) => Promise<void>;
	readonly agentDir: string;
	readonly defaultCwd: string;
	readonly messageIds?: Map<string, string>;
	readonly workspaceRoots: Set<string>;
	readonly emitEvent: (event: DroneEvent) => void;
	readonly callHost?: HostCallInvoker;
}
