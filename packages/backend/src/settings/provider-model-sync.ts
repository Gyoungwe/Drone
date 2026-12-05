import type { SyncProviderModelsInput, SyncProviderModelsResult } from "@drone/shared";

type JsonObject = Record<string, unknown>;

export interface SyncedUpstreamModel {
	id: string;
	name?: string;
	contextWindow?: number;
	imageInput?: boolean;
}

export interface ProviderModelSyncDeps {
	builtinIds: ReadonlySet<string>;
	readAuth: () => Promise<JsonObject>;
	readModels: () => Promise<JsonObject>;
	updateModels: (mutator: (draft: JsonObject) => void) => Promise<unknown>;
	updateAuth: (mutator: (draft: JsonObject) => void) => Promise<unknown>;
	refreshLocalModels: () => Promise<void>;
	getModelCount: (providerId: string) => Promise<number>;
	fetchImpl?: typeof fetch;
	timeoutMs?: number;
}

const SYNC_TIMEOUT_MS = 12_000;
const MAX_SYNCED_MODELS = 500;
const LOCAL_CATALOG_ONLY = new Set(["antigravity-acp", "openai-codex", "github-copilot"]);
const DEFAULT_BASE_URLS: Readonly<Record<string, string>> = {
	openai: "https://api.openai.com/v1",
	anthropic: "https://api.anthropic.com/v1",
	deepseek: "https://api.deepseek.com",
	openrouter: "https://openrouter.ai/api/v1",
	google: "https://generativelanguage.googleapis.com/v1beta/openai",
	"google-gemini": "https://generativelanguage.googleapis.com/v1beta/openai",
	xai: "https://api.x.ai/v1",
	groq: "https://api.groq.com/openai/v1",
	mistral: "https://api.mistral.ai/v1",
	together: "https://api.together.xyz/v1",
	fireworks: "https://api.fireworks.ai/inference/v1",
	moonshot: "https://api.moonshot.cn/v1",
	"kimi-coding": "https://api.moonshot.cn/v1",
	zhipu: "https://open.bigmodel.cn/api/paas/v4",
	siliconflow: "https://api.siliconflow.cn/v1",
	perplexity: "https://api.perplexity.ai",
	cerebras: "https://api.cerebras.ai/v1",
	ollama: "http://127.0.0.1:11434/v1",
	lmstudio: "http://127.0.0.1:1234/v1",
};

const isObject = (value: unknown): value is JsonObject =>
	Boolean(value) && typeof value === "object" && !Array.isArray(value);

const hasControlChars = (text: string): boolean => {
	for (let i = 0; i < text.length; i++) {
		const code = text.charCodeAt(i);
		if (code < 32 || code === 127) return true;
	}
	return false;
};

const cleanText = (value: unknown): string | undefined => {
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	return !trimmed || hasControlChars(trimmed) ? undefined : trimmed;
};

function extractContextWindow(raw: JsonObject): number | undefined {
	for (const key of ["context_window", "max_input_tokens", "context_length"] as const) {
		const candidate = raw[key];
		if (typeof candidate === "number" && Number.isFinite(candidate)) {
			const rounded = Math.round(candidate);
			if (rounded >= 1024 && rounded <= 10_000_000) return rounded;
		}
	}
	return undefined;
}

function detectImageInput(raw: JsonObject): boolean {
	if (Array.isArray(raw.input) && raw.input.includes("image")) return true;
	if (Array.isArray(raw.input_modalities) && raw.input_modalities.includes("image")) return true;
	if (isObject(raw.architecture) && typeof raw.architecture.modality === "string") {
		if (raw.architecture.modality.toLowerCase().includes("image")) return true;
	}
	return (isObject(raw.capabilities) && raw.capabilities.vision === true) || raw.vision === true;
}

/** 解析上游 /models 响应（兼容 { data }、{ models } 或顶层数组） */
export function parseUpstreamModels(payload: unknown): SyncedUpstreamModel[] {
	const items = Array.isArray(payload)
		? payload
		: isObject(payload) && Array.isArray(payload.data)
			? payload.data
			: isObject(payload) && Array.isArray(payload.models)
				? payload.models
				: [];
	const seen = new Set<string>();
	const result: SyncedUpstreamModel[] = [];
	for (const item of items) {
		const id = typeof item === "string" ? cleanText(item) : isObject(item) ? cleanText(item.id) : undefined;
		if (!id || seen.has(id)) continue;
		seen.add(id);
		const rec = isObject(item) ? item : {};
		const name = cleanText(rec.display_name) ?? cleanText(rec.name);
		const contextWindow = extractContextWindow(rec);
		result.push({
			id,
			...(name && name !== id ? { name } : {}),
			...(contextWindow ? { contextWindow } : {}),
			...(detectImageInput(rec) ? { imageInput: true } : {}),
		});
		if (result.length >= MAX_SYNCED_MODELS) break;
	}
	return result;
}

/** 合并上游拉取的模型与 models.json 已有模型（保留已有模型的自定义覆写与手动模型） */
export function mergeSyncedModels(existing: unknown, synced: readonly SyncedUpstreamModel[]): JsonObject[] {
	const existingMap = new Map<string, JsonObject>();
	const existingOrder: string[] = [];
	if (Array.isArray(existing)) {
		for (const raw of existing) {
			if (!isObject(raw) || typeof raw.id !== "string" || !raw.id.trim()) continue;
			existingMap.set(raw.id, raw);
			existingOrder.push(raw.id);
		}
	}
	const merged: JsonObject[] = [];
	const seen = new Set<string>();
	for (const m of synced) {
		seen.add(m.id);
		const prev = existingMap.get(m.id);
		const base: JsonObject = prev ? { ...prev } : { id: m.id };
		if (typeof base.name !== "string" && m.name) base.name = m.name;
		if (base.contextWindow === undefined && m.contextWindow) base.contextWindow = m.contextWindow;
		if (base.input === undefined && m.imageInput) base.input = ["text", "image"];
		merged.push(base);
	}
	for (const id of existingOrder) {
		if (!seen.has(id)) {
			const prev = existingMap.get(id);
			if (prev) merged.push(prev);
		}
	}
	return merged;
}

function resolveCredential(authEntry: unknown, inputKey?: string): string | undefined {
	if (inputKey?.trim()) return inputKey.trim();
	if (!isObject(authEntry)) return undefined;
	for (const key of ["key", "access", "accessToken", "token"] as const) {
		const value = authEntry[key];
		if (typeof value === "string" && value.trim()) return value.trim();
	}
	return undefined;
}

function buildRequestHeaders(url: URL, apiKey?: string, api?: string): Record<string, string> {
	const headers: Record<string, string> = { Accept: "application/json" };
	if (!apiKey) return headers;
	headers.Authorization = `Bearer ${apiKey}`;
	if (api?.toLowerCase().includes("anthropic") || url.hostname.toLowerCase().includes("anthropic.com")) {
		headers["x-api-key"] = apiKey;
		headers["anthropic-version"] = "2023-06-01";
	}
	return headers;
}

async function fetchUpstreamPayload(
	baseUrl: string,
	apiKey: string | undefined,
	api: string | undefined,
	fetchImpl: typeof fetch,
	timeoutMs: number,
): Promise<unknown> {
	let parsedUrl: URL;
	try {
		parsedUrl = new URL(baseUrl);
	} catch {
		throw new Error("Base URL 格式无效，必须以 http:// 或 https:// 开头");
	}
	if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:")
		throw new Error("Base URL 必须以 http:// 或 https:// 开头");
	const trimmed = baseUrl.replace(/\/+$/, "");
	const headers = buildRequestHeaders(parsedUrl, apiKey, api);
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	try {
		let res = await fetchImpl(`${trimmed}/models`, { method: "GET", headers, signal: controller.signal });
		if (res.status === 404 && !/\/v\d+(?:beta)?$/i.test(trimmed))
			res = await fetchImpl(`${trimmed}/v1/models`, { method: "GET", headers, signal: controller.signal });
		if (!res.ok) {
			const detail = (await res.text().catch(() => "")).trim().slice(0, 180);
			throw new Error(`同步上游模型失败（HTTP ${res.status}${detail ? `：${detail}` : ""}）`);
		}
		return await res.json();
	} catch (error) {
		if (controller.signal.aborted) throw new Error("同步上游模型列表超时（12 秒）");
		throw error;
	} finally {
		clearTimeout(timer);
	}
}

/** 同步指定 provider 的上游模型列表并合并落盘到 models.json，随后刷新本地运行时模型目录 */
export async function syncUpstreamProviderModels(
	deps: ProviderModelSyncDeps,
	input: SyncProviderModelsInput,
): Promise<SyncProviderModelsResult> {
	const providerId = input.providerId.trim();
	if (!providerId) throw new Error("Provider ID 不能为空");
	const modelsDoc = await deps.readModels();
	const providers = isObject(modelsDoc.providers) ? modelsDoc.providers : {};
	const stored = isObject(providers[providerId]) ? providers[providerId] : undefined;
	const storedBase = typeof stored?.baseUrl === "string" ? stored.baseUrl.trim() : "";
	const draftBase = input.baseUrl?.trim() ?? "";
	const isBuiltin = deps.builtinIds.has(providerId);
	const baseUrl = draftBase || storedBase || DEFAULT_BASE_URLS[providerId] || "";
	if (!draftBase && !storedBase && (LOCAL_CATALOG_ONLY.has(providerId) || (isBuiltin && !baseUrl))) {
		await deps.refreshLocalModels();
		const total = await deps.getModelCount(providerId);
		return { synced: total, total };
	}
	if (!baseUrl) throw new Error("请先填写 Base URL 后再同步上游模型列表");
	const apiKey = resolveCredential((await deps.readAuth())[providerId], input.apiKey);
	const api = input.api?.trim() || (typeof stored?.api === "string" ? stored.api : undefined);
	const synced = parseUpstreamModels(
		await fetchUpstreamPayload(
			baseUrl,
			apiKey,
			api,
			deps.fetchImpl ?? fetch,
			deps.timeoutMs ?? SYNC_TIMEOUT_MS,
		),
	);
	if (synced.length === 0) throw new Error("上游接口未返回任何可用模型");
	await deps.updateModels((draft) => {
		const nextProviders = isObject(draft.providers) ? draft.providers : {};
		const entry = isObject(nextProviders[providerId]) ? { ...nextProviders[providerId] } : {};
		if (draftBase) entry.baseUrl = draftBase;
		else if (!isBuiltin && !entry.baseUrl) entry.baseUrl = baseUrl;
		if (api && (!isBuiltin || entry.baseUrl)) entry.api = api;
		else if (!isBuiltin && !entry.api) entry.api = "openai-completions";
		if (input.name?.trim()) entry.name = input.name.trim();
		entry.models = mergeSyncedModels(entry.models, synced);
		nextProviders[providerId] = entry;
		draft.providers = nextProviders;
	});
	const draftKey = input.apiKey?.trim();
	if (draftKey) {
		await deps.updateAuth((auth) => {
			auth[providerId] = { type: "api_key", key: draftKey };
		});
	}
	await deps.refreshLocalModels();
	const total = await deps.getModelCount(providerId);
	return { synced: synced.length, total: Math.max(total, synced.length) };
}
