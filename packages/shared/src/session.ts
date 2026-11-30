import type { AgentSessionEvent as PiAgentSessionEvent } from "@earendil-works/pi-coding-agent";
import type { CapabilityState } from "./capabilities";
import type { SessionPackageVersion } from "./packages";
import type { ProgressDisplay } from "./progress-display";
import type { SkillInvocationDisplay } from "./skill-invocation";
import type { SubagentPanelRun, SubagentRunData } from "./subagent";
import type { TaskView } from "./task-workbench";
import type { TurnRoute } from "./turn-route";
import type { ReportedUsage } from "./usage-display";

/** 顶栏打开的会话持久化（重启恢复用，由主进程写入 userData/tabs.json） */
export interface SavedTabs {
	files: string[];
	activeFile: string | null;
}

/** 主题模式：system = 跟随系统 prefers-color-scheme */
export type ThemeMode = "light" | "dark" | "system";

/** 自定义背景：image 为主进程 userData/backgrounds/ 下的文件名（renderer 经 pi-bg:// 协议加载）；dim 为遮罩不透明度 0–1（越大背景越淡） */
export interface BackgroundSettings {
	image: string | null;
	dim: number;
}

/** 应用 UI 状态持久化（重启恢复用，主进程写 userData/ui-state.json）：新会话复用上次的模型/思考级别；主题与背景设置 */
export interface UiState {
	currentModel: { provider: string; modelId: string } | null;
	thinkingLevel: string;
	theme: ThemeMode;
	background: BackgroundSettings;
	/** 中央状态动画开关（任务运行时对话区中央显示放大 orb，盖文字层之上 + 半透明遮罩压暗身后文字；与状态行小 orb 解耦；旧版本文件缺省为 false） */
	centerOrbEnabled: boolean;
	/** 界面语言：渲染进程经 UiStateSave 推给主进程/后端，决定 Agent 的回复语言规则与宿主文案 */
	language?: "zh" | "en";
	/** 桌面端偏好（P11）；缺省按 DEFAULT_DESKTOP_PREFS */
	desktop?: import("./desktop-prefs").DesktopPrefs;
}

/** 会话元数据（IPC 往返用，独立于 pi 内部类型） */
/** 会话模型引用（provider + 模型 id） */
export interface SessionModelRef {
	provider: string;
	modelId: string;
}

export interface SessionMeta {
	sessionId: string;
	/** 会话文件路径（持久化会话）；内存会话为 undefined */
	sessionFile?: string;
	cwd: string;
	/** 会话标题（用户设置或自动生成） */
	name?: string;
	modelLabel?: string;
	/** 会话当前使用的模型（活跃会话才有值；未选择为 null） */
	model?: SessionModelRef | null;
	/** 会话当前思考级别（活跃会话才有值；未选择为 null） */
	thinkingLevel?: string | null;
	/** 是否仍在内存中活跃（否则是历史会话） */
	active: boolean;
	/** 只读会话（subagent 产物检视，spec §8.1）：禁用输入/fork/撤回/模型切换 */
	readOnly?: boolean;
	/** 消息条数（用于历史列表展示） */
	messageCount: number;
	/** 创建时间（unix 毫秒） */
	createdAt: number;
	/** 最后活动时间（unix 毫秒，历史会话列表排序/分组用） */
	modifiedAt?: number;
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
	/** 参数（JSON 字符串） */
	args: string;
	/** 执行输出 */
	output: string;
	/** unified patch（仅 edit 工具成功时从 toolResult.details.patch 提取；历史回放 diff 侧栏用） */
	diff?: string;
	/** 工具执行结束时刻（jsonl toolResult entry 的 timestamp；历史回放轮次计时用） */
	endedAt?: number;
	/** 工具开始执行时刻（历史回放推导：所属 assistant entry 的落盘时刻 = 模型输出结束、工具开始执行；
	 * 无 entry 时间或推导结果不合理时缺省 → 不显示步骤时长） */
	startedAt?: number;
	isError: boolean;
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
	/** Per-turn routing explanation. Empty text; the card renders `route`. */
	route?: TurnRoute;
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

/** 随消息附带的图片（pi ImageContent；data 为纯 base64，不含 data URL 前缀） */
export interface ImageInput {
	data: string;
	mimeType: string;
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
}

/** 权限确认请求（由 backend 的 uiContext.confirm 桥接产生） */
/** 请求类别：path=路径类工具（可提供「允许此目录」建议根），command=命令类，bot-definition=非自带 bot 定义的启动确认（只由宿主填，界面不响应回车并显示正文），other=其余 */
export type PermissionRequestKind = "path" | "command" | "bot-definition" | "other";

export interface PermissionRequest {
	id: string;
	sessionId: string;
	title: string;
	message: string;
	kind: PermissionRequestKind;
	/** path 类越界时建议加入工作区的根目录（git 根候选；无安全候选时缺省） */
	suggestDir?: string;
}

/**
 * allow=仅本次调用；allowAlways=本项目持久记忆（按标题）；allowDir=把建议根加入工作区；
 * allowRun=本次运行（本条用户消息触发的 agent run）内全部放行：会话内存态，agent_end 自动失效，
 * 不落盘、不跨 run 继承——「一次授权跑到底」而不放松长期边界。
 */
export type PermissionAnswer = "allow" | "deny" | "allowAlways" | "allowDir" | "allowRun";

/** 权限请求已裁决（answered=true 为批准/拒绝，false 为取消/过期）。 */
export interface PermissionResolved {
	sessionId: string;
	requestId: string;
	answered: boolean;
}

/** 权限门控配置（enabled=false = 手改 permissions.json 卸载内置门控的隐藏逃生舱，UI 无入口） */
export interface PermissionConfigInfo {
	enabled: boolean;
}

/** 会话权限模式：default = 按规则审批；fullAccess = 一切放行 + 高危调用写审计。按会话内存态，不落盘、不跨会话继承、重启归零。 */
export type PermissionMode = "default" | "strict" | "fullAccess";

/** 上下文管理模式（二态；缺省 evaporation。
 * 物理存储 = settings.json 单一决策 key contextEvaporation.enabled
 * （缺整个 key 或 enabled≠false → evaporation；遗留 acpCompressionEnabled 键读侧忽略、写侧顺带清除） */
export type ContextManagerMode = "evaporation" | "off";

/** 上下文管理配置（设置 UI 二态控件） */
export interface ContextManagerConfigInfo {
	mode: ContextManagerMode;
}

/** channel-watch 跨会话频道唤醒配置（设置 UI 开关；键在 ~/.pi/agent/settings.json，缺省=开） */
export interface ChannelWatchConfigInfo {
	enabled: boolean;
}

/**
 * 项目信任选项（添加项目/创建会话前，项目含 .pi/ 资源或祖先 .agents/skills 需用户决策）。
 * 刻意从 CLI 的五选项精简为两个（信任/不信任，均落盘）：「仅本次」在 draft 拉命令
 * + 建会话双检查点的流程里语义不明且场景极少。
 */
export interface TrustOption {
	key: "trust" | "deny";
}

/** 项目信任请求（发生在会话创建前，无 sessionId） */
export interface TrustRequest {
	id: string;
	cwd: string;
	options: TrustOption[];
}

/** 信任应答：所选选项在 TrustRequest.options 中的下标 */
export type TrustAnswer = number;

/** git 分支信息（项目管理页/空态分支选择器用） */
export interface GitBranches {
	current: string | null;
	branches: string[];
}

/** 应用信息（设置 → 关于页展示，来自主进程） */
export interface AppInfo {
	/** 应用名 */
	name: string;
	/** 应用版本 */
	version: string;
	electron: string;
	chrome: string;
	node: string;
	platform: string;
	arch: string;
	/** 项目仓库地址（关于页/帮助跳转） */
	repoUrl: string;
}

/** 已加载资源的作用域（用户级 ~/.pi/agent / 项目级 / 临时合成） */
export type ResourceScope = "user" | "project" | "temporary";

/** 已加载的 skill（设置页 skills 面板数据源） */
export interface LoadedSkill {
	name: string;
	description: string;
	/** 来源作用域 */
	scope: ResourceScope;
	/** 来源标记（如用户级目录名 / 项目名） */
	source: string;
	/** SKILL.md 文件路径 */
	path: string;
	/** 可验证的上游仓库身份；没有锁定映射的本地技能不填写。 */
	repository?: string;
	/** 上游仓库的锁定提交（内置研究技能才有）。 */
	repositoryCommit?: string;
	/** 上游仓库内的相对 SKILL.md 路径。 */
	repositoryPath?: string;
	/** 是否禁用模型自动调用（仅手动触发） */
	disableModelInvocation: boolean;
}

/** 已加载的扩展（设置页 extensions 面板数据源） */
export interface LoadedExtension {
	/** 显示名（路径 basename；内置 inline 扩展用合成名） */
	name: string;
	/** 扩展路径（inline 扩展为合成路径） */
	path: string;
	scope: ResourceScope;
	/** 来源标记 */
	source: string;
	/** 隐藏扩展（如部分内部扩展） */
	hidden: boolean;
	/** 注册的工具数 */
	toolsCount: number;
	/** 注册的工具名（用于识别 subagent 家族） */
	tools: string[];
	/** 注册的斜杠命令名 */
	commands: string[];
	/** 注册的 flag 数 */
	flagsCount: number;
	/** 注册的快捷键数 */
	shortcutsCount: number;
}

/**
 * Installed first-party Pi packages, as the host found them.  These are separate
 * from the session's loaded extension rows: a package can contribute an extension
 * without exposing its npm package identity through Pi's loader.
 */
export interface HostPluginPackage {
	name: string;
	version: string;
	host: "desktop" | "pi";
	status: "available" | "configure" | "unavailable";
	/** Runtime version currently serving this host capability, when it differs from package metadata. */
	currentVersion?: string | null;
	/** Version staged for the next safe session/worker boundary. */
	nextSessionVersion?: string | null;
	/** Last bounded worker/package lifecycle state. */
	lifecycleState?: "unconfigured" | "staged" | "verified" | "enabled" | "disabled" | "rolled_back";
	lastLifecycleError?: string;
	/** Package source and manifest projection used by the plugin source page. */
	source?: "drone" | "builtin" | "unknown";
	packageKind?: "pi" | "desktop-ui";
	description?: string;
	capabilities?: string[];
	piApiVersion?: number;
	pluginApi?: number;
	minHostVersion?: string;
	hosts?: string[];
	tools?: string[];
	permissions?: unknown;
	/** Whether permissions/tools/capabilities came from a Drone manifest. */
	manifestDeclared?: boolean;
}

export interface ResourceDiagnosticInfo {
	type: "warning" | "error" | "collision";
	message: string;
	path?: string;
}

export interface LoadedResources {
	skills: LoadedSkill[];
	skillDiagnostics: ResourceDiagnosticInfo[];
	extensions: LoadedExtension[];
	extensionErrors: { path: string; error: string }[];
	hostPlugins?: HostPluginPackage[];
	packageVersions?: SessionPackageVersion[];
	/** 当前会话模型实际可见的按需能力/工具/skill 与 schema footprint；关闭 lazyCapabilities 时省略。 */
	capabilities?: CapabilityState;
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

/** Public, actionable background reviewer output. It carries no hidden model reasoning. */
export interface ReviewerFindingEvent {
	type: "reviewer_finding";
	finding: {
		id: string;
		code:
			| "untraceable-number"
			| "figure-code-mismatch"
			| "citation-without-receipt"
			| "review-timeout"
			| "review-budget-exhausted";
		severity: "low" | "medium" | "high";
		location: {
			kind: "body" | "paragraph" | "line" | "artifact";
			paragraph?: number;
			line?: number;
			artifactId?: string;
			path?: string;
		};
		detail: string;
		suggestion: string;
		handled: boolean;
		independent?: boolean;
		nonIndependentReason?: string;
		trigger?: "deliverable-write" | "milestone-complete" | "publication-projection";
		contentHash?: string;
	};
}

/** 宿主状态条文案：后端在 tool_execution_start 上按工具清单（drone.activity，挂钩 1）盖章，渲染层不再按工具名猜测。 */
export interface HostActivityStamp {
	text: string;
	phase: string;
}
export type ToolExecutionStartEvent = Extract<PiAgentSessionEvent, { type: "tool_execution_start" }> & {
	hostActivity?: HostActivityStamp;
};

export type SessionEvent =
	| Exclude<PiAgentSessionEvent, { type: "tool_execution_start" }>
	| ToolExecutionStartEvent
	| SubagentMutexEvent
	| ContextEvaporatedEvent
	| StreamGuardTrippedEvent
	| ModelWaitEvent
	| ExtensionNotificationEvent
	| ExtensionStatusEvent
	| SubagentRunEvent
	| ReviewerFindingEvent;

/** 渲染进程收到的统一事件包络 */
export interface SessionEventEnvelope {
	sessionId: string;
	event: SessionEvent;
}
