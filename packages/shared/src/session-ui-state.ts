import type {
	ApprovalScenario,
	ContextualApprovalOption,
	PermissionCredentialContext,
	PermissionResourceProposalContext,
} from "@gyoungwe/drone-contracts/nsh-protocol/types-approval";

/** 顶栏打开的会话持久化（重启恢复用，由主进程写入 userData/tabs.json） */
export interface SavedTabs {
	files: string[];
	activeFile: string | null;
}

/** 主题模式：system = 跟随系统 prefers-color-scheme */
export type ThemeMode = "light" | "dark" | "system";

/** 独立字号预设档位（配合 100% 锁定缩放） */
export const FONT_SCALES = ["sm", "md", "lg", "xl"] as const;
export type FontScale = (typeof FONT_SCALES)[number];

/** 自定义背景：image 为主进程 userData/backgrounds/ 下的文件名（renderer 经 pi-bg:// 协议加载）；dim 为遮罩不透明度 0–1（越大背景越淡） */
export interface BackgroundSettings {
	image: string | null;
	dim: number;
}

/** 应用 UI 状态持久化（重启恢复用，主进程写 userData/ui-state.json）。 */
export interface UiState {
	currentModel: { provider: string; modelId: string } | null;
	thinkingLevel: string;
	theme: ThemeMode;
	background: BackgroundSettings;
	centerOrbEnabled: boolean;
	language?: "zh" | "en";
	uiFontScale?: FontScale;
	codeFontScale?: FontScale;
	desktop?: import("./desktop-prefs").DesktopPrefs;
}

/** 权限确认请求类别（由 backend 的 uiContext.confirm 桥接产生） */
export type PermissionRequestKind = "path" | "command" | "bot-definition" | "other";

/** Compact origin shown beside a permission or ask request raised by a child bot. */
export interface SessionRequestSource {
	botName: string;
	taskSummary?: string;
}

export type PermissionSessionScope = "ssh-host-routine";

export interface PermissionRequest {
	id: string;
	sessionId: string;
	title: string;
	message: string;
	kind: PermissionRequestKind;
	/** Structured child-bot origin; legacy `[bot]` title prefixes remain supported. */
	source?: SessionRequestSource;
	/** Changes the allow-session label when the remembered key grants a host-wide SSH scope. */
	sessionScope?: PermissionSessionScope;
	/** 最多记到本会话（不可逆命令、下载后执行、切不开的链式命令）：界面不给「本项目总是」 */
	sessionOnly?: boolean;
	/** 显式确认（bot 首派、候选采纳、扩展 ctx.ui.confirm）：一次一答，界面只给「拒绝 / 允许」 */
	explicit?: boolean;
	readonly scenario?: ApprovalScenario;
	readonly intentSummary?: string;
	readonly options?: readonly ContextualApprovalOption[];
	readonly allowDenyFeedback?: boolean;
	readonly credentialContext?: PermissionCredentialContext;
	readonly resourceProposalContext?: PermissionResourceProposalContext;
}

/** 三种记法：allow=只这一次；allowSession=本会话同标题（内存，关会话失效）；allowAlways=本项目总是（workspaces.json，sessionOnly 时只记本会话）。 */
export type PermissionAnswer = "allow" | "deny" | "allowSession" | "allowAlways";

/** 权限请求已裁决（answered=true 为批准/拒绝，false 为取消/过期）。 */
export interface PermissionResolved {
	sessionId: string;
	requestId: string;
	answered: boolean;
	answer?: PermissionAnswer;
}

/** 权限门控配置（enabled=false = 手改 permissions.json 卸载内置门控的隐藏逃生舱，UI 无入口） */
export interface PermissionConfigInfo {
	enabled: boolean;
}

/** 会话权限模式：default = 按规则审批；fullAccess = 一切放行 + 高危调用写审计。按会话内存态，不落盘、不跨会话继承、重启归零；已删的「严格」档仍可作为 setMode 输入，按 default + 本会话关掉项目内编辑自动放行处理。 */
export type PermissionMode = "default" | "fullAccess";

/** 上下文管理模式（二态；缺省 evaporation。物理存储 = settings.json 单一决策 key contextEvaporation.enabled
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

/** 应用信息（设置 → 关于页展示，来自主进程） */
export interface AppInfo {
	/** 应用名 */
	name: string;
	/** 当前运行的核心版本 */
	version: string;
	/** 不可变桌面壳体版本 */
	shellVersion?: string;
	/** 核心代码来源：内置或热更新槽位 */
	coreSource?: "builtin" | "hot-slot";
	/** 不可变壳体原生 ABI 指纹 */
	shellAbi?: string;
	electron: string;
	chrome: string;
	node: string;
	platform: string;
	arch: string;
	/** 项目仓库地址（关于页/帮助跳转） */
	repoUrl: string;
}
