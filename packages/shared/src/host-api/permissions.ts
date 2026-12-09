import { Type } from "typebox";
import type { AskRequest, AskResolved, AskResponse } from "../ask";
import type {
	ChannelWatchConfigInfo,
	ContextManagerConfigInfo,
	ContextManagerMode,
	PermissionAnswer,
	PermissionConfigInfo,
	PermissionMode,
	PermissionRequest,
	PermissionResolved,
	TrustAnswer,
	TrustRequest,
} from "../session";
import { CwdSchema } from "./common-schemas";
import { defineDomain } from "./define";

const AskResponseSchema = Type.Unsafe<AskResponse>({ type: "object" });
const PermissionAnswerSchema = Type.Union([
	Type.Literal("allow"),
	Type.Literal("deny"),
	Type.Literal("allowSession"),
	Type.Literal("allowAlways"),
]);
/** 项目信任现状（只读查询的结果；不弹窗、不写盘） */
export interface ProjectTrustState {
	trusted: boolean;
	/** trust.json 里保存过的决定（含上层目录继承）；null = 没做过决定 */
	decision: boolean | null;
	/** 项目里有没有需要信任才加载的资源（.pi/ 扩展、设置、项目技能等） */
	protectedResources: boolean;
}
const ProjectTrustStateSchema = Type.Unsafe<ProjectTrustState>({ type: "object" });
const PermissionModeSchema = Type.Union([Type.Literal("default"), Type.Literal("fullAccess")]);
/** 输入另收已删的 "strict"（旧调用方不报错；后端按 default + 关项目内编辑自动放行处理）。 */
const PermissionModeInputSchema = Type.Unsafe<PermissionMode>(
	Type.Union([PermissionModeSchema, Type.Literal("strict")]),
);
const ContextManagerModeSchema = Type.Union([Type.Literal("evaporation"), Type.Literal("off")]);
const PermissionConfigSchema = Type.Unsafe<PermissionConfigInfo>({ type: "object" });
const ContextManagerConfigSchema = Type.Unsafe<ContextManagerConfigInfo>({ type: "object" });
const ChannelWatchConfigSchema = Type.Unsafe<ChannelWatchConfigInfo>({ type: "object" });

/** 渲染器重载/首载回补用的当前挂起交互快照（只读）。 */
export interface PendingPromptsSnapshot {
	permissions: PermissionRequest[];
	asks: AskRequest[];
	trusts: TrustRequest[];
}
const PendingPromptsSnapshotSchema = Type.Unsafe<PendingPromptsSnapshot>({ type: "object" });

/** Permissions settings host API; all methods remain desktop-only. */
export const PermissionsContract = defineDomain("permissions", {
	methods: {
		respondAsk: {
			args: Type.Tuple([Type.String({ minLength: 1 }), AskResponseSchema]),
			result: Type.Boolean(),
		},
		respondPermission: {
			args: Type.Tuple([Type.String({ minLength: 1 }), PermissionAnswerSchema]),
			result: Type.Void(),
		},
		getConfig: { args: Type.Tuple([]), result: PermissionConfigSchema },
		getMode: { args: Type.Tuple([Type.String({ minLength: 1 })]), result: PermissionModeSchema },
		setMode: {
			args: Type.Tuple([Type.String({ minLength: 1 }), PermissionModeInputSchema]),
			result: Type.Void(),
		},
		contextManagerGetConfig: { args: Type.Tuple([]), result: ContextManagerConfigSchema },
		contextManagerSetMode: { args: Type.Tuple([ContextManagerModeSchema]), result: Type.Void() },
		channelWatchGetConfig: { args: Type.Tuple([]), result: ChannelWatchConfigSchema },
		channelWatchSetEnabled: { args: Type.Tuple([Type.Boolean()]), result: Type.Void() },
		respondTrust: {
			args: Type.Tuple([Type.String({ minLength: 1 }), Type.Integer()]),
			result: Type.Void(),
		},
		/** 只读：项目信任现状，不弹窗 */
		trustGet: { args: Type.Tuple([CwdSchema]), result: ProjectTrustStateSchema },
		/** 重新弹信任确认（补救入口），按用户的选择落盘；没有直接设值的接口 */
		trustReview: { args: Type.Tuple([CwdSchema]), result: ProjectTrustStateSchema },
		/** 只读：当前所有挂起的权限审批、ask_user 问询与项目信任请求（渲染器重载回补） */
		listPendingPrompts: { args: Type.Tuple([]), result: PendingPromptsSnapshotSchema },
		/** 只读：「本项目总是允许」记下的条目 */
		allowedList: { args: Type.Tuple([CwdSchema]), result: Type.Array(Type.String()) },
		/** 撤销一条「本项目总是允许」（只收紧，不放宽） */
		allowedRevoke: {
			args: Type.Tuple([CwdSchema, Type.String({ minLength: 1 })]),
			result: Type.Array(Type.String()),
		},
	},
	events: {
		askRequest: Type.Unsafe<AskRequest>({ type: "object" }),
		askResolved: Type.Unsafe<AskResolved>({ type: "object" }),
		permissionRequest: Type.Unsafe<PermissionRequest>({ type: "object" }),
		permissionResolved: Type.Unsafe<PermissionResolved>({ type: "object" }),
		trustRequest: Type.Unsafe<TrustRequest>({ type: "object" }),
	},
});

export interface PermissionsApi {
	respondAsk(requestId: string, response: AskResponse): Promise<boolean>;
	onAskRequest(cb: (req: AskRequest) => void): () => void;
	onAskResolved(cb: (result: AskResolved) => void): () => void;
	respondPermission(requestId: string, answer: PermissionAnswer): Promise<void>;
	/** 读取权限门控配置（enabled=false = 手改 permissions.json 的隐藏逃生舱态，chip 禁用提示用） */
	getPermissionConfig(): Promise<PermissionConfigInfo>;
	/** 读取会话权限模式（default 缺省；关 tab 重开后端已归零，renderer 对齐真值用） */
	getPermissionMode(sessionId: string): Promise<PermissionMode>;
	/** 设置会话权限模式（内存态即时生效、不落盘、重启归零） */
	setPermissionMode(sessionId: string, mode: PermissionMode): Promise<void>;
	/** 读取上下文管理模式（evaporation / off 二态派生） */
	getContextManagerConfig(): Promise<ContextManagerConfigInfo>;
	/** 设置上下文管理模式（写后 ≤2s 生效，无需重开会话） */
	setContextManagerMode(mode: ContextManagerMode): Promise<void>;
	/** 读取 channel-watch 频道唤醒开关状态 */
	getChannelWatchConfig(): Promise<ChannelWatchConfigInfo>;
	/** 设置 channel-watch 开关（下一 session_start 生效：目录 init/watcher/工具注册全部跟随） */
	setChannelWatchEnabled(enabled: boolean): Promise<void>;
	/** 应答项目信任请求（optionIndex 为 TrustRequest.options 下标） */
	respondTrust(requestId: string, answer: TrustAnswer): Promise<void>;
	onPermissionRequest(cb: (req: PermissionRequest) => void): () => void;
	onPermissionResolved(cb: (result: PermissionResolved) => void): () => void;
	/** 只读查询项目信任现状（不弹窗、不写盘） */
	getProjectTrust(cwd: string): Promise<ProjectTrustState>;
	/** 补救入口：重新弹信任确认，按用户在信任窗里的选择落盘；返回之后的现状 */
	reviewProjectTrust(cwd: string): Promise<ProjectTrustState>;
	/** 只读：枚举当前所有仍在等待用户响应的权限审批、问询与项目信任请求（渲染器重载恢复用） */
	listPendingPrompts(): Promise<PendingPromptsSnapshot>;
	/** 只读：「本项目总是允许」记下的条目 */
	listProjectAllowed(cwd: string): Promise<string[]>;
	/** 撤销一条「本项目总是允许」，返回剩下的条目 */
	revokeProjectAllowed(cwd: string, pattern: string): Promise<string[]>;
	/** 订阅项目信任请求；返回取消函数 */
	onTrustRequest(cb: (req: TrustRequest) => void): () => void;
}
