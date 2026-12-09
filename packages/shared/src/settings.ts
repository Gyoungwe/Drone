/** 设置页相关类型（IPC 往返用，独立于 pi 内部类型） */

/** pi-ai 的 KnownApi 协议可选值（自定义 provider 时用） */
export const KNOWN_APIS = [
	"openai-completions",
	"openai-responses",
	"anthropic-messages",
	"google-generative-ai",
	"google-vertex",
	"google-antigravity",
	"azure-openai-responses",
	"mistral-conversations",
	"bedrock-converse-stream",
	"openai-codex-responses",
	"pi-messages",
] as const;

export type KnownApiId = (typeof KNOWN_APIS)[number];

export interface ListProvidersOptions {
	/** true 时强制从 pi.dev 联网拉取最新模型目录（绕过 4h 新鲜度窗口）；默认 false 只用内置目录 + 本地缓存 */
	forceNetwork?: boolean;
}

/** 用户级模型偏好（<agentDir>/drone/model-prefs.json）。 */
export const SUBAGENT_THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type SubagentThinkingLevel = (typeof SUBAGENT_THINKING_LEVELS)[number];

export interface ModelPrefs {
	/** 隐藏的模型 id（provider → modelId 列表）；隐藏不影响已经选中的会话运行 */
	hiddenModels: Record<string, string[]>;
	/** 默认隐藏全部模型的 Provider 列表（新同步/新增模型自动默认隐藏，仅 shownModels 放行） */
	hiddenProviders?: string[];
	/** 当所属 Provider 处于 hiddenProviders 时，单独放行的模型白名单（格式 provider/modelId） */
	shownModels?: string[];
	/** provider/model；缺省 = 跟随主会话模型。 */
	subagentModels: Record<string, string>;
	/** 缺省 = 跟随主会话 thinking；显式值必须被目标模型支持。 */
	subagentThinking: Record<string, SubagentThinkingLevel>;
	/** 后台审稿是否允许调用模型；默认关闭，仅执行规则审查。 */
	backgroundReviewerModel: boolean;
}

/** 构造模型白名单键 `provider/modelId`。 */
export function modelPrefKey(provider: string, modelId: string): string {
	return `${provider}/${modelId}`;
}

/**
 * 统一模型可见性纯函数：
 * - 若 provider 在 hiddenProviders 中：仅 shownModels 显式放行的模型可见（新同步模型默认隐藏）；
 * - 否则沿用 hiddenModels 黑名单逻辑。
 */
export function isModelHidden(
	prefs: Pick<ModelPrefs, "hiddenModels" | "hiddenProviders" | "shownModels"> | null | undefined,
	provider: string,
	modelId: string,
): boolean {
	if (!prefs) return false;
	if (prefs.hiddenProviders?.includes(provider)) {
		return !(prefs.shownModels ?? []).includes(modelPrefKey(provider, modelId));
	}
	return prefs.hiddenModels[provider]?.includes(modelId) ?? false;
}

/** 设置页可配置的子代理（仅内置与用户级定义，不含项目级）。 */
export interface SubagentInfo {
	name: string;
	description: string;
	source: "builtin" | "user";
}

export interface ProviderModelInfo {
	id: string;
	name: string;
	/** 是否支持思考/推理（运行时生效值：models.json 覆写优先，否则 SDK 目录值） */
	reasoning?: boolean;
	/** 上下文窗口 tokens（运行时生效值） */
	contextWindow?: number;
	/** 最大输出 tokens（运行时生效值） */
	maxTokens?: number;
	/** 支持图片输入（运行时生效值） */
	imageInput?: boolean;
	/** models.json 对该模型做过手动属性覆写（modelOverrides 或自定义模型的 input/contextWindow/maxTokens） */
	hasOverride?: boolean;
	/** 本机会话历史累计 token 用量（<agentDir>/sessions 汇总；0 / 缺省 = 未用过） */
	usageTokens?: number;
}

/** 单模型属性覆写（写 models.json；null = 清除该项覆写、恢复 SDK 默认，缺省 = 不改） */
export interface ProviderModelOverrideInput {
	providerId: string;
	modelId: string;
	imageInput?: boolean | null;
	/** 1024 ≤ n ≤ 10_000_000 */
	contextWindow?: number | null;
	maxTokens?: number | null;
}

/** 同步上游模型列表请求（允许传入尚未保存的草稿 baseUrl/apiKey/api/name） */
export interface SyncProviderModelsInput {
	providerId: string;
	baseUrl?: string;
	apiKey?: string;
	api?: string;
	name?: string;
}

/** 同步上游模型列表结果 */
export interface SyncProviderModelsResult {
	synced: number;
	total: number;
}

/** provider 的订阅登录（OAuth）能力标记（来自 SDK `provider.auth.oauth`） */
export interface ProviderOAuthInfo {
	/** SDK 提供的登录选项文案（如 "Sign in with SuperGrok or X Premium"） */
	loginLabel?: string;
	/** 是否订阅制访问 */
	isSubscription?: boolean;
}

export interface ProviderInfo {
	id: string;
	/** 显示名 */
	name: string;
	/** 是否来自 models.json 的自定义 provider */
	custom: boolean;
	/** 覆写内置 provider（models.json 有配置且 id 为内置，如 openai——pi 官方「覆写 baseUrl 共享官方模型列表」语义）；区别于真·自定义全新 id */
	overridesBuiltin?: boolean;
	/** 是否有可用凭证 */
	configured: boolean;
	/** 凭证来源：stored / runtime / environment / models_json_key / models_json_command */
	authSource?: string;
	authLabel?: string;
	/** 支持订阅登录（OAuth）时存在；UI 据此显示「订阅登录」入口 */
	oauth?: ProviderOAuthInfo;
	/** 有交互式 api_key 登录（如 Google Vertex 的 ADC/服务账号/API key 三选一）时存在；UI 据此显示「登录」入口 */
	apiKeyLogin?: boolean;
	/** 自定义 provider 的 baseUrl（来自 models.json，编辑表单预填用；内置 provider 不填） */
	baseUrl?: string;
	/** 自定义 provider 的 api 协议（编辑表单预填用；内置 provider 不填） */
	api?: string;
	/** 已在 models.json 落盘的自定义模型定义（原文回填，编辑表单预填用；区别于 runtime 全量 models） */
	customModels?: CustomProviderModelInput[];
	/** 全量模型（内置 + models.json 自定义 + 远程目录 overlay，展示用） */
	models: ProviderModelInfo[];
}

/** 订阅登录过程中的输入/选择提示（pi AuthPrompt 的 IPC 镜像；signal 不可跨进程，已剥离为 prompt-cancel 事件） */
export type LoginAuthPrompt =
	| { type: "text"; message: string; placeholder?: string }
	| { type: "secret"; message: string; placeholder?: string }
	| { type: "manual_code"; message: string; placeholder?: string }
	| {
			type: "select";
			message: string;
			options: readonly { id: string; label: string; description?: string }[];
	  };

/** 订阅登录过程中的状态事件（pi AuthEvent 的 IPC 镜像） */
export type LoginAuthEvent =
	| { type: "info"; message: string; links?: readonly { url: string; label?: string }[] }
	| { type: "auth_url"; url: string; instructions?: string }
	| {
			type: "device_code";
			userCode: string;
			verificationUri: string;
			intervalSeconds?: number;
			expiresInSeconds?: number;
	  }
	| { type: "progress"; message: string };

/** main → renderer 登录事件载荷（按 loginId 归属一次登录流程；promptId 关联应答/取消） */
export type LoginEventPayload = { loginId: string } & (
	| { kind: "event"; event: LoginAuthEvent }
	| { kind: "prompt"; promptId: string; prompt: LoginAuthPrompt }
	| { kind: "prompt-cancel"; promptId: string }
);

/** 登录流程最终结果（settings:loginStart 的 invoke 返回值；取消不算错误） */
export interface LoginResult {
	ok: boolean;
	/** 用户主动取消（或 SDK 侧流程中止） */
	cancelled?: boolean;
	error?: string;
}

export interface CustomProviderModelInput {
	id: string;
	name?: string;
	/** 支持思考/推理；缺省 SDK 按 false 处理（思考深度会被钳到 off） */
	reasoning?: boolean;
	/** 上下文窗口 tokens；缺省 SDK 按 128000 */
	contextWindow?: number;
	/** 最大输出 tokens；缺省 SDK 按 16384 */
	maxTokens?: number;
	/** 支持图片输入；缺省仅文本 */
	imageInput?: boolean;
}

export interface CustomProviderInput {
	id: string;
	name?: string;
	baseUrl: string;
	/** KnownApiId 之一 */
	api: string;
	models: CustomProviderModelInput[];
	/** 可选；保存进 auth.json（0600），不写进 models.json */
	apiKey?: string;
}

/** 更新自定义 provider：ID 为主键不可改；apiKey 留空 = 保持不变（删除凭证走行上的「移除凭证」/「删除」） */
export type CustomProviderUpdateInput = CustomProviderInput;

export interface ProviderTestResult {
	ok: boolean;
	/** 失败原因（网络/鉴权等错误信息） */
	error?: string;
	/** 测试时实际使用的模型 */
	modelId?: string;
}

/** 内置 Pi 内核、本机 Pi CLI 与 Antigravity 运行时/登录状态（零密钥字段） */
export interface RuntimeEnvironmentStatus {
	piSdkVersion: string;
	piCliVersion: string | null;
	antigravity: {
		installed: boolean;
		source: "agy-cli" | "managed-acp" | "none";
		version: string | null;
		loggedIn: boolean;
		account: string | null;
		authMode: "profile-oauth" | "local-cli" | "api-key" | "none";
	};
}

/** 手动检查或更新 Antigravity 运行时的结构化反馈 */
export interface AntigravityUpdateResult {
	ok: boolean;
	updated: boolean;
	version: string | null;
	message: string;
	downloadUrl?: string;
}

export type LiteratureTranslateMode = "translate" | "explain";
export type LiteratureTargetLanguage = "zh" | "en";

/** 文献划词学术翻译 / 精解请求（仅发送用户显式划取的片段与可选标题，绝不上传整本手稿）。 */
export interface LiteratureTranslateInput {
	text: string;
	mode: LiteratureTranslateMode;
	title?: string;
	targetLanguage?: LiteratureTargetLanguage;
}

export interface LiteratureTranslateTerm {
	term: string;
	meaning: string;
}

/** 文献划词学术翻译 / 精解结果（含提取的专业术语双语对照与实际生效模型）。 */
export interface LiteratureTranslateResult {
	translation: string;
	terms: LiteratureTranslateTerm[];
	modelUsed: string;
}
