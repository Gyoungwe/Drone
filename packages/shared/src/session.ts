import type { AgentSessionEvent as PiAgentSessionEvent } from "@earendil-works/pi-coding-agent";
import type { ContextRecall } from "./context-recall";
import type { BotProposalDetails } from "./host-api/bots";
import type { LoadedSkill } from "./loaded-resources";
import type { PendingQueueItem } from "./pending-queue";
import type { ProgressDisplay } from "./progress-display";
import type { RouteHint } from "./route-hint";
import type { SkillInvocationDisplay } from "./skill-invocation";
import type { SubagentPanelRun, SubagentRunData, SubagentRunVerdict } from "./subagent";
import type { TaskView } from "./task-workbench";
import type { ReportedUsage } from "./usage-display";

export type {
	AppInfo,
	BackgroundSettings,
	ChannelWatchConfigInfo,
	ContextManagerConfigInfo,
	ContextManagerMode,
	FontScale,
	PermissionAnswer,
	PermissionConfigInfo,
	PermissionMode,
	PermissionRequest,
	PermissionRequestKind,
	PermissionResolved,
	PermissionSessionScope,
	SavedTabs,
	SessionRequestSource,
	ThemeMode,
	TrustAnswer,
	TrustOption,
	TrustRequest,
	UiState,
} from "./session-ui-state";
export { FONT_SCALES } from "./session-ui-state";

/** 会话元数据（IPC 往返用，独立于 pi 内部类型）与模型引用 */
export interface SessionModelRef {
	provider: string;
	modelId: string;
}

export interface SessionMeta {
	sessionId: string;
	/** Optional live-session ownership metadata; older session records omit it. */
	sessionKind?: "main" | "subagent";
	parentSessionId?: string;
	botName?: string;
	runId?: string;
	/** 会话文件路径（持久化会话）；内存会话为 undefined */
	sessionFile?: string;
	cwd: string;
	name?: string;
	modelLabel?: string;
	model?: SessionModelRef | null;
	thinkingLevel?: string | null;
	active: boolean;
	readOnly?: boolean;
	botId?: string;
	messageCount: number;
	createdAt: number;
	modifiedAt?: number;
	/** Drone-private archive flag projected from `<agentDir>/drone/archived-sessions.json`. */
	archived?: boolean;
}

export interface SessionStats {
	/** Existing SDK getSessionStats fields, forwarded without another billing engine. */
	cacheReadTokens?: number;
	cacheWriteTokens?: number;
	totalTokens?: number;
	requests?: number;
	scope?: "sdk-session";
	/** 累计 token 用量 */
	inputTokens: number;
	outputTokens: number;
	/** 累计费用（美元） */
	cost: number;
}

/** 历史会话中的一次工具调用（渲染用） */
export interface SessionToolCall {
	blockIndex?: number;
	id: string;
	name: string;
	args: string;
	output: string;
	diff?: string;
	endedAt?: number;
	startedAt?: number;
	isError: boolean;
	details?: unknown;
}

/** 历史 user 消息（打开历史会话时回放用；不依赖 pi 内部类型） */
export interface SessionUserMessage {
	role: "user";
	text: string;
	thinking: string;
	tools: SessionToolCall[];
	/** user 消息附带的图片 */
	images: ImageInput[];
	timestamp: number;
	/** 会话树中的 entry id（撤回精确定位用，匹配失败时缺省） */
	entryId?: string;
	/** 已展开 skill 的安全展示信息（不含正文或路径） */
	skill?: SkillInvocationDisplay;
	/** 已持久化的完整文本（skill 展开或展示净化后保留）；只供撤回匹配，绝不能展示、复制或进入可访问文本 */
	sourceText?: string;
}

/** 历史 assistant 消息（打开历史会话时回放用；不依赖 pi 内部类型） */
export interface SessionAssistantMessage {
	cycleId?: string;
	usage?: ReportedUsage;
	progress?: ProgressDisplay;
	role: "assistant";
	hostStatus?: true;
	taskView?: TaskView;
	/** The harness's per-turn routing hint. Empty text; rendered inside ProcessBlock. */
	route?: RouteHint;
	/** First-turn automatic memory & knowledge-base recall metadata; rendered inside ProcessBlock. */
	contextRecall?: ContextRecall;
	text: string;
	thinking: string;
	tools: SessionToolCall[];
	images: ImageInput[];
	timestamp: number;
	/** 会话树中的 entry id（fork 精确定位用，匹配失败时缺省） */
	entryId?: string;
	/** 已持久化的完整正文（展示净化后保留）；只供 fork fallback 匹配，绝不能展示、复制或进入可访问文本 */
	sourceText?: string;
	/** 停因原样透传（仅 "error" 被消费，历史回放错误卡数据源；旧会话文件无此字段 → undefined → 不产卡） */
	stopReason?: string;
	/** LLM 错误详情（stopReason==="error" 时存在；历史回放错误卡 detail 数据源） */
	errorMessage?: string;
}

/** 历史会话消息（打开历史会话时回放用；不依赖 pi 内部类型） */
export type SessionMessage =
	| SessionUserMessage
	| SessionAssistantMessage
	| {
			/** show_image 工具主动展示给用户的图片（独立消息，不进工具卡） */
			role: "image";
			images: ImageInput[];
			/** 原文件路径（工具参数，仅调试用） */
			paths: string[];
			timestamp: number;
	  }
	| {
			/** subagent 工具调用的结果（独立消息，不进工具卡折叠区） */
			role: "subagent";
			runs: SubagentRunData[];
			timestamp: number;
	  }
	| {
			/** B4b：bot_propose 提议卡片（custom entry `pi-bots:proposal`） */
			role: "botProposal";
			proposal: BotProposalDetails;
			timestamp: number;
	  };

export interface AvailableModel {
	provider: string;
	/** provider 显示名（如 "Anthropic"） */
	providerName: string;
	id: string;
	/** 展示名，如 "Claude Opus 4.5" */
	label: string;
	/** 是否有可用凭证 */
	authed: boolean;
	/** 该模型支持的思考深度（off/minimal/low/medium/high/xhigh/max 子集）；未提供时 UI 按全量显示 */
	thinkingLevels?: string[];
	/** 是否支持图片输入（多模态）；未提供时按支持处理（未知不拦截，fail-open） */
	imageInput?: boolean;
}

/** 外置展示型大图侧车只读协议名（文件存于 `<agentDir>/drone/session-media/`） */
export const SESSION_MEDIA_PROTOCOL = "drone-media";

/** 外置展示型大图侧车文件名白名单（严格 64 位小写 SHA-256 + 允许图片扩展名） */
export const SESSION_MEDIA_FILENAME_RE = /^[0-9a-f]{64}\.(?:png|jpe?g|webp|gif)$/;

/** 随消息附带的图片（pi ImageContent；data 为纯 base64，不含 data URL 前缀；展示型大图外置时 data 为空串并携带 mediaId） */
export interface ImageInput {
	data: string;
	mimeType: string;
	/** 外置媒体侧车文件名（`<sha256>.<ext>`，仅展示型工具输出图使用） */
	mediaId?: string;
	/** 可选原始像素宽度（用于离屏等宽高比占位，防止回滚 CLS） */
	width?: number;
	/** 可选原始像素高度（用于离屏等宽高比占位，防止回滚 CLS） */
	height?: number;
}

/** 斜杠命令来源 */
export type SlashCommandSource = "builtin" | "template" | "skill" | "extension";

/** 斜杠命令条目（补全面板展示用） */
export interface SlashCommandInfo {
	/** Display/search aliases; canonical name is still the exact SDK invocation. */
	aliases?: string[];
	/** Owning skill for a first-party action; not another standalone setup workflow. */
	ownerSkill?: string;
	/** 命令名，不含前导 / */
	name: string;
	description: string;
	argumentHint?: string;
	source: SlashCommandSource;
	/** 内置命令是否已在桌面端实现（模板/skill/扩展命令恒为 true，SDK 原生处理） */
	supported: boolean;
	skill?: LoadedSkill;
}

/** 当前模型上下文使用情况（圆环进度条用；percent/tokens 为 null 表示未知，如刚压缩后） */
export interface ContextUsageInfo {
	/** 估计的已用上下文 tokens */
	tokens: number | null;
	/** 模型最大上下文窗口 */
	contextWindow: number;
	/** 已用百分比（0-100），未知为 null */
	percent: number | null;
}

/** 运行中排队的消息（clearQueue 返回结构；桌面端只用 followUp，steering 恒为空） */
export interface QueuedMessages {
	steering: string[];
	followUp: string[];
}

export interface CreateSessionOptions {
	cwd: string;
	provider?: string;
	modelId?: string;
	thinkingLevel?: string;
	/** 新建会话时的初始 bot 身份（缺省 `main`；非 `main` 时创建后自动发送 `/bot use <id>`）。 */
	initialBotId?: string;
}

/** Drone 自己产生的会话 UI 事件（不进入 pi 子会话 trace）。 */
export interface SubagentMutexEvent {
	type: "subagent_mutex";
	extensionPath: string;
	tools: string[];
}

/** H4：上下文蒸发本轮精简了旧工具结果 → 对话里一行系统提示（不进 trace）。 */
export interface ContextEvaporatedEvent {
	type: "context_evaporated";
	/** 本轮新精简（snip + stub）的旧工具结果条数 */
	count: number;
}

/** 首轮自动召回记忆与关联知识库条目 → 渲染进本轮 ProcessBlock 顶部步骤流。 */
export interface ContextRecallEvent {
	type: "context_recall";
	recall: ContextRecall;
	timestamp: number;
}

/** StreamGuard 熔断 trip（病态输出流自动中止）→ 合成 UI 事件（不进 trace，reducer 产 warning 条）。 */
export interface StreamGuardTrippedEvent {
	type: "stream_guard_tripped";
	/** StreamGuardVerdict 的 trip 形态，如 "consecutive_whitespace" / "message_size" */
	verdict: string;
}

/** pi 事件 + Drone UI 事件，跨 IPC 统一转发。 */
export type { PiAgentSessionEvent as AgentSessionEvent };
/** Official extension UI notifications are transient and use the generic session transport. */
export interface ExtensionNotificationEvent {
	type: "extension_notification";
	severity: "info" | "warning" | "error";
	message: string;
}

/** Keyed transient extension status. A null key clears the revoked session UI. */
export interface ExtensionStatusEvent {
	type: "extension_status";
	key: string | null;
	text: string | null;
}

/** Successful live model selection projected by the host into the transcript stream. */
export interface ModelSelectEvent {
	type: "model_select";
	model: { id: string; provider: string };
	source: "set" | "cycle" | "restore";
}

export interface ModelWaitEvent {
	type: "model_wait";
	status: "waiting" | "resumed" | "stopping" | "stop-failed" | "timed-out";
	errorMessage?: string;
	lastActivityAt: number;
	timeoutMs: number;
}

/**
 * 子智能体面板运行事件：后端派发登记表每次变化整条推送（排队 / 运行 / 需要回复 / 等待审批 /
 * 完成 / 失败 / 中止 / 进入上下文）。不进 trace；reducer 据此维护聊天里的派发行，面板 store 据此列表。
 */
export interface SubagentRunEvent {
	type: "subagent_run";
	run: SubagentPanelRun;
}

/** Versioned pi-bots lifecycle projection for a resumable child session. */
export interface SubagentLifecycleEvent {
	type: "subagent_lifecycle";
	verdict?: SubagentRunVerdict;
	runId: string;
	dispatchId: string;
	parentSessionId: string;
	childSessionId: string;
	botName: string;
	lifecycleState: "running" | "blocked" | "completed" | "stopped_without_report" | "failed" | "cancelled";
	outcome?: "succeeded" | "blocked" | "failed" | "cancelled" | "stopped_without_report";
	revision: number;
	resumable: boolean;
	sessionFile?: string;
	handoffId?: string;
	artifacts?: { path: string; kind?: string; summary?: string }[];
	checksRun?: { name: string; status: "passed" | "failed" | "skipped"; summary?: string }[];
	reportPath?: string;
	needsInputReason?: string;
	summary?: string;
}

/** 宿主状态条文案：后端在 tool_execution_start 上按工具清单（drone.activity，挂钩 1）盖章，渲染层不再按工具名猜测。 */
export interface HostActivityStamp {
	text: string;
	phase: string;
}
export type ToolExecutionStartEvent = Extract<PiAgentSessionEvent, { type: "tool_execution_start" }> & {
	hostActivity?: HostActivityStamp;
};
export type QueueUpdateEvent = Extract<PiAgentSessionEvent, { type: "queue_update" }> & {
	pendingMessages?: PendingQueueItem[];
};

export type SessionEvent =
	| Exclude<PiAgentSessionEvent, { type: "tool_execution_start" | "queue_update" }>
	| ToolExecutionStartEvent
	| QueueUpdateEvent
	| SubagentMutexEvent
	| ContextEvaporatedEvent
	| ContextRecallEvent
	| StreamGuardTrippedEvent
	| ModelWaitEvent
	| ModelSelectEvent
	| ExtensionNotificationEvent
	| ExtensionStatusEvent
	| SubagentRunEvent
	| SubagentLifecycleEvent;

/** 渲染进程收到的统一事件包络 */
export interface SessionEventEnvelope {
	sessionId: string;
	event: SessionEvent;
}
