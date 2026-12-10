import { type CustomProviderInput, KNOWN_APIS, type ProviderInfo } from "@drone/shared";
import {
	EMPTY_MODEL_ROW,
	type ModelRow,
	modelsToRows,
	rowsToModelInputs,
	rowsValid,
} from "../../components/settings/providers/model-rows";

/**
 * 提供商编辑表单（纯逻辑）。三种模式：
 * - builtin：官方提供商，只改端点覆写（空 = 官方地址）与密钥（空 = 不改）；模型列表跟官方走；
 * - custom：已添加的自定义兼容端点，ID 锁定（models.json / 会话模型引用的主键），其余可改；
 * - new：新增自定义兼容端点。
 */
export type EditorMode = "builtin" | "custom" | "new";

export interface ProviderForm {
	id: string;
	name: string;
	baseUrl: string;
	api: string;
	apiKey: string;
	models: ModelRow[];
}

export function editorMode(provider: ProviderInfo | null): EditorMode {
	if (!provider) return "new";
	return provider.custom ? "custom" : "builtin";
}

export function initialForm(provider: ProviderInfo | null): ProviderForm {
	if (!provider)
		return {
			id: "",
			name: "",
			baseUrl: "",
			api: KNOWN_APIS[0],
			apiKey: "",
			models: [{ ...EMPTY_MODEL_ROW }],
		};
	return {
		id: provider.id,
		// ProviderInfo.name 缺省回落为 id；没有显示名时留空，让占位提示生效
		name: provider.name !== provider.id ? provider.name : "",
		baseUrl: provider.baseUrl ?? "",
		api: provider.api ?? KNOWN_APIS[0],
		apiKey: "",
		// 只预填已落盘的自定义模型（不把运行时全量模型写回 models.json）
		models: provider.custom ? modelsToRows(provider.customModels ?? []) : [],
	};
}

/** 能否保存：自定义要有 ID、端点和合法模型行；官方随时可存（全空 = 回到官方地址、不改密钥） */
export function canSave(mode: EditorMode, form: ProviderForm): boolean {
	if (mode === "builtin") return true;
	return form.id.trim() !== "" && form.baseUrl.trim() !== "" && rowsValid(form.models);
}

export function toCustomInput(form: ProviderForm): CustomProviderInput {
	return {
		id: form.id.trim(),
		name: form.name.trim() || undefined,
		baseUrl: form.baseUrl.trim(),
		api: form.api,
		models: rowsToModelInputs(form.models),
		apiKey: form.apiKey.trim() || undefined,
	};
}

/** 能否在模型胶囊区直接补充目录外模型 ID（已落盘、端点与协议齐全的自定义 / 中转条目） */
export function canAppendModels(provider: ProviderInfo): boolean {
	return provider.custom && Boolean(provider.baseUrl && provider.api);
}

/** 以已落盘配置为准追加模型 ID（不带入表单里未保存的改动；密钥留空 = 保持不变） */
export function appendCustomModels(provider: ProviderInfo, ids: readonly string[]): CustomProviderInput {
	return {
		id: provider.id,
		name: provider.name !== provider.id ? provider.name : undefined,
		baseUrl: provider.baseUrl ?? "",
		api: provider.api ?? KNOWN_APIS[0],
		models: [...(provider.customModels ?? []), ...ids.map((id) => ({ id }))],
	};
}

/** 表单模型行同步追加（只有一行空白占位时直接替换），保证之后「保存」不会丢掉刚加的模型 */
export function appendModelRows(rows: readonly ModelRow[], ids: readonly string[]): ModelRow[] {
	const kept = rows.length === 1 && !rows[0]?.id.trim() ? [] : rows;
	return [...kept, ...ids.map((id) => ({ ...EMPTY_MODEL_ROW, id }))];
}

/** 协议下拉：models.json 里理论上必是已知协议；不在表内也照常显示当前值 */
export function apiOptions(current: string): readonly string[] {
	return (KNOWN_APIS as readonly string[]).includes(current) ? KNOWN_APIS : [current, ...KNOWN_APIS];
}

/** 支持交互式登录（官方 OAuth 订阅或云账号交互认证；自定义兼容端点除外） */
export function supportsInteractiveLogin(provider: ProviderInfo | null | undefined): boolean {
	return Boolean(provider && !provider.custom && (provider.oauth || provider.apiKeyLogin));
}

/** 纯 OAuth 订阅提供商（无 API Key 接入模式，不强迫填写 API Key） */
const PURE_OAUTH_PROVIDER_IDS: ReadonlySet<string> = new Set([
	"openai-codex",
	"github-copilot",
	"antigravity-acp",
	"google-ai-ultra",
]);

export function isPureOAuthProvider(provider: ProviderInfo | null | undefined): boolean {
	if (!provider || provider.custom) return false;
	return Boolean(provider.oauth) && PURE_OAUTH_PROVIDER_IDS.has(provider.id);
}

/** 快捷登录栏与下拉分组排序权重：常用官方 OAuth 与云认证置顶 */
const QUICK_OAUTH_ORDER: Readonly<Record<string, number>> = {
	"antigravity-acp": 0,
	"google-ai-ultra": 1,
	anthropic: 2,
	openai: 3,
	"openai-codex": 4,
	"github-copilot": 5,
	openrouter: 6,
	"kimi-coding": 7,
	xai: 8,
	meta: 9,
	radius: 10,
	"google-vertex": 11,
	"amazon-bedrock": 12,
};

export function sortLoginProviders(providers: readonly ProviderInfo[]): ProviderInfo[] {
	return providers.toSorted((a, b) => {
		const rankA = QUICK_OAUTH_ORDER[a.id] ?? 99;
		const rankB = QUICK_OAUTH_ORDER[b.id] ?? 99;
		if (rankA !== rankB) return rankA - rankB;
		return a.name.localeCompare(b.name);
	});
}
