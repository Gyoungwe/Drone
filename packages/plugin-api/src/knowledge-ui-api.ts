/** Request and response shapes of the knowledge UI operations; transport-only, no host implementation. */
export type KnowledgeCloudMode =
	| "disabled"
	| "unchecked"
	| "offline"
	| "unauthorized"
	| "read-only"
	| "ready"
	| "error";

/** Cloud status is a transport projection; it never contains credentials or note content. */
export interface KnowledgeCloudStatus {
	configured: boolean;
	/** 密码来源：环境变量优先于界面保存；仅标识来源，不含密码本身 */
	passwordSource: "env" | "saved" | null;
	endpoint: string;
	folder: string;
	mode: KnowledgeCloudMode;
	reachable: boolean;
	authenticated: boolean;
	initialized: boolean;
	writable: boolean | null;
	lastCheckedAt: string | null;
	message: string | null;
	warnings: string[];
}

export interface KnowledgeCloudNote {
	path: string;
	text: string;
	hash: string;
	/** 仅强 ETag 可用于条件写入；缺省时只读。 */
	version: string | null;
	bytes: number;
	lastModified: string | null;
}

export interface KnowledgeCloudWriteResult {
	path: string;
	status: "created" | "updated" | "conflict" | "offline" | "forbidden" | "unknown";
	version: string | null;
	hash: string;
	message: string | null;
}

export interface KnowledgeCloudSyncItem {
	path: string;
	status: "unchanged" | "pulled" | "pushed" | "conflict" | "skipped" | "failed";
	localHash: string | null;
	remoteVersion: string | null;
	message: string | null;
}

/** Versions shown in the cloud sync preview and accepted as the write baseline. */
export interface KnowledgeCloudSyncPreview {
	path: string;
	localHash: string | null;
	remoteHash: string | null;
	remoteVersion: string | null;
}

export interface KnowledgeCloudSyncResult {
	mode: "pull" | "push";
	completed: boolean;
	items: KnowledgeCloudSyncItem[];
	warnings: string[];
}
export type KnowledgeCloudConflictResolution = "local" | "remote";
export interface ResearchRunsRequest {
	cwd?: string | null;
	project?: string | null;
	limit?: number;
}
export interface ResearchRunRequest {
	cwd?: string | null;
	runDir?: string | null;
	runId?: string | null;
}
export interface KnowledgePageRequest {
	cwd?: string | null;
	offset?: number;
	limit?: number;
	revision?: number;
}
export interface WikiModelReviewInput {
	cwd: string;
	sessionId: string;
	token: string;
	requestId: string;
	acknowledged: true;
	autoApply: boolean;
}
/** 知识库视图搜索框：共享知识 + 当前项目的只读检索 */
export interface KnowledgeSearchRequest {
	cwd?: string | null;
	bindingRevision: number;
	query: string;
	limit?: number;
}
export interface KnowledgeMaintenanceSettings {
	enabled: boolean;
	maxItems: number;
	dailyLimit: number;
	/** Optional provider/model key (`provider/id`); null uses the first configured model. */
	model?: string | null;
}
export interface KnowledgeMaintenanceRun {
	startedAt: string;
	processed: number;
	modelCalls: number;
	items: Array<{ id: string; kind: string; status: string; reason?: string }>;
}
