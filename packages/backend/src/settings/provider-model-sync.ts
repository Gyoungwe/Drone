import type { SyncProviderModelsInput, SyncProviderModelsResult } from "@drone/shared";
import {
	type BoundedResponse,
	followRedirects,
	type HttpsDownloadFetcher,
	readBoundedBytes,
} from "../https-download";

type JsonObject = Record<string, unknown>;

export interface SyncedUpstreamModel {
	id: string;
	name?: string;
	contextWindow?: number;
	imageInput?: boolean;
	reasoning?: boolean;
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
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_ERROR_BODY_BYTES = 8 * 1024;
const PROVIDER_ID_RE = /^[a-z0-9][a-z0-9-_]*$/i;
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

const CONTEXT_WINDOW_KEYS = [
	"context_window",
	"max_input_tokens",
	"context_length",
	"max_model_len",
	"n_ctx",
	"n_ctx_train",
] as const;
const META_CONTEXT_WINDOW_KEYS = ["n_ctx", "n_ctx_train", "context_length", "max_model_len"] as const;
const REASONING_PARAMS = new Set(["reasoning", "include_reasoning", "enable_thinking"]);
const REASONING_MODEL_ID_RE = /(?:^|[-_/.:])(?:qwen4|qwq|r1|thinking|reasoner)(?:$|[-_/.:])/iu;

function readPositiveContext(obj: JsonObject, keys: readonly string[]): number | undefined {
	for (const key of keys) {
		const candidate = obj[key];
		if (typeof candidate === "number" && Number.isFinite(candidate)) {
			const rounded = Math.round(candidate);
			if (rounded >= 1024 && rounded <= 10_000_000) return rounded;
		}
	}
	return undefined;
}

function extractContextWindow(raw: JsonObject): number | undefined {
	const direct = readPositiveContext(raw, CONTEXT_WINDOW_KEYS);
	if (direct !== undefined) return direct;
	return isObject(raw.meta) ? readPositiveContext(raw.meta, META_CONTEXT_WINDOW_KEYS) : undefined;
}

function hasMmproj(obj: JsonObject): boolean {
	if (obj.mmproj === true) return true;
	if (typeof obj.mmproj !== "string") return false;
	const val = obj.mmproj.trim().toLowerCase();
	return val.length > 0 && val !== "none" && val !== "false" && val !== "null";
}

function detectImageInput(raw: JsonObject): boolean {
	if (Array.isArray(raw.input) && raw.input.includes("image")) return true;
	if (Array.isArray(raw.input_modalities) && raw.input_modalities.includes("image")) return true;
	if (Array.isArray(raw.modalities) && raw.modalities.includes("image")) return true;
	if (isObject(raw.modalities)) {
		if (raw.modalities.vision === true) return true;
		if (Array.isArray(raw.modalities.input) && raw.modalities.input.includes("image")) return true;
	}
	if (isObject(raw.architecture) && typeof raw.architecture.modality === "string") {
		if (raw.architecture.modality.toLowerCase().includes("image")) return true;
	}
	if (Array.isArray(raw.capabilities) && raw.capabilities.some((c) => c === "vision" || c === "multimodal")) {
		return true;
	}
	if (
		isObject(raw.capabilities) &&
		(raw.capabilities.vision === true || raw.capabilities.multimodal === true)
	) {
		return true;
	}
	if (raw.vision === true || raw.multimodal === true || hasMmproj(raw)) return true;
	return (
		isObject(raw.meta) && (raw.meta.vision === true || raw.meta.multimodal === true || hasMmproj(raw.meta))
	);
}

function detectReasoning(id: string, raw: JsonObject): boolean {
	if (raw.reasoning === false) return false;
	if (raw.reasoning === true) return true;
	if (isObject(raw.capabilities)) {
		if (raw.capabilities.reasoning === false || raw.capabilities.thinking === false) return false;
		if (raw.capabilities.reasoning === true || raw.capabilities.thinking === true) return true;
	}
	if (
		Array.isArray(raw.supported_parameters) &&
		raw.supported_parameters.some((p) => typeof p === "string" && REASONING_PARAMS.has(p))
	) {
		return true;
	}
	if (isObject(raw.meta) && (raw.meta.reasoning === true || raw.meta.thinking === true)) return true;
	return REASONING_MODEL_ID_RE.test(id);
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
			...(detectReasoning(id, rec) ? { reasoning: true } : {}),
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
		if (base.reasoning === undefined && m.reasoning) base.reasoning = true;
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

function scrubSecret(text: string, apiKey?: string): string {
	let out = text.replaceAll(/Bearer\s+[A-Za-z0-9._~+/=-]{8,}/giu, "Bearer [REDACTED]");
	if (apiKey) out = out.replaceAll(apiKey, "[REDACTED]");
	return out;
}

function buildRequestHeaders(url: URL, apiKey?: string, api?: string): Record<string, string> {
	const headers: Record<string, string> = { Accept: "application/json" };
	if (!apiKey) return headers;
	headers.Authorization = `Bearer ${apiKey}`;
	const host = url.hostname.toLowerCase();
	const isAnthropicHost = host === "anthropic.com" || host.endsWith(".anthropic.com");
	if (api?.toLowerCase().includes("anthropic") || isAnthropicHost) {
		headers["x-api-key"] = apiKey;
		headers["anthropic-version"] = "2023-06-01";
	}
	return headers;
}

function parseSafeBaseUrl(baseUrl: string): { parsed: URL; cleanBase: string } {
	if (hasControlChars(baseUrl)) throw new Error("Base URL 包含非法控制字符");
	let parsed: URL;
	try {
		parsed = new URL(baseUrl);
	} catch {
		throw new Error("Base URL 格式无效，必须以 http:// 或 https:// 开头");
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
		throw new Error("Base URL 必须以 http:// 或 https:// 开头");
	}
	if (parsed.username || parsed.password) throw new Error("Base URL 不允许包含内嵌凭据");
	if (parsed.search || parsed.hash) throw new Error("Base URL 不允许包含查询参数或锚点");
	return { parsed, cleanBase: `${parsed.origin}${parsed.pathname.replace(/\/+$/u, "")}` };
}

async function fetchSameOrigin(
	initialUrl: string,
	originUrl: URL,
	headers: Record<string, string>,
	fetchImpl: typeof fetch,
	signal: AbortSignal,
): Promise<BoundedResponse> {
	const { response } = await followRedirects(new URL(initialUrl), {
		fetcher: fetchImpl as unknown as HttpsDownloadFetcher,
		method: "GET",
		headers,
		signal,
		missingLocationError: () => new Error("同步上游模型失败：重定向缺少目标地址"),
		tooManyRedirectsError: () => new Error("同步上游模型失败：重定向次数过多"),
		validateRedirect: (location, current) => {
			let nextUrl: URL;
			try {
				nextUrl = new URL(location, current);
			} catch {
				throw new Error("同步上游模型失败：重定向目标地址无效");
			}
			if (nextUrl.protocol !== "http:" && nextUrl.protocol !== "https:")
				throw new Error("拒绝跳转到非 http(s) 协议");
			if (originUrl.protocol === "https:" && nextUrl.protocol !== "https:")
				throw new Error("拒绝从 https 降级重定向到 http");
			if (nextUrl.origin !== originUrl.origin) throw new Error("拒绝跨源重定向，以防 API 凭据泄漏");
			return nextUrl;
		},
	});
	return response;
}

async function readBoundedText(res: BoundedResponse, maxBytes: number, limitError: string): Promise<string> {
	const bytes = await readBoundedBytes(res, maxBytes, () => new Error(limitError));
	return bytes.toString("utf8");
}

async function fetchUpstreamPayload(
	baseUrl: string,
	apiKey: string | undefined,
	api: string | undefined,
	fetchImpl: typeof fetch,
	timeoutMs: number,
): Promise<unknown> {
	const { parsed, cleanBase } = parseSafeBaseUrl(baseUrl);
	const headers = buildRequestHeaders(parsed, apiKey, api);
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	try {
		let res = await fetchSameOrigin(`${cleanBase}/models`, parsed, headers, fetchImpl, controller.signal);
		if (res.status === 404 && !/\/v\d+(?:beta)?$/i.test(cleanBase)) {
			res = await fetchSameOrigin(`${cleanBase}/v1/models`, parsed, headers, fetchImpl, controller.signal);
		}
		if (!res.ok) {
			const rawDetail = await readBoundedText(res, MAX_ERROR_BODY_BYTES, "").catch(() => "");
			const detail = scrubSecret(rawDetail, apiKey).trim().slice(0, 180);
			throw new Error(`同步上游模型失败（HTTP ${res.status}${detail ? `：${detail}` : ""}）`);
		}
		const bodyText = await readBoundedText(res, MAX_RESPONSE_BYTES, "上游模型列表响应超过 4 MB 上限");
		try {
			return JSON.parse(bodyText) as unknown;
		} catch {
			throw new Error("上游接口返回了无效的 JSON 响应");
		}
	} catch (error) {
		if (controller.signal.aborted) throw new Error("同步上游模型列表超时（12 秒）");
		if (error instanceof Error && apiKey && error.message.includes(apiKey)) {
			throw new Error(scrubSecret(error.message, apiKey));
		}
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
	if (!providerId || !PROVIDER_ID_RE.test(providerId)) throw new Error("Provider ID 格式无效");
	const modelsDoc = await deps.readModels();
	const providers = isObject(modelsDoc.providers) ? modelsDoc.providers : {};
	const rawStored = Object.hasOwn(providers, providerId) ? providers[providerId] : undefined;
	const stored = isObject(rawStored) ? rawStored : undefined;
	const storedBase = typeof stored?.baseUrl === "string" ? stored.baseUrl.trim() : "";
	const draftBase = input.baseUrl?.trim() ?? "";
	const isBuiltin = deps.builtinIds.has(providerId);
	const defaultBase = Object.hasOwn(DEFAULT_BASE_URLS, providerId) ? DEFAULT_BASE_URLS[providerId] : "";
	const baseUrl = draftBase || storedBase || defaultBase || "";
	if (!draftBase && !storedBase && (LOCAL_CATALOG_ONLY.has(providerId) || (isBuiltin && !baseUrl))) {
		await deps.refreshLocalModels();
		const total = await deps.getModelCount(providerId);
		return { synced: total, total };
	}
	if (!baseUrl) throw new Error("请先填写 Base URL 后再同步上游模型列表");
	const authDoc = await deps.readAuth();
	const authEntry = Object.hasOwn(authDoc, providerId) ? authDoc[providerId] : undefined;
	const apiKey = resolveCredential(authEntry, input.apiKey);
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
		const cur = Object.hasOwn(nextProviders, providerId) ? nextProviders[providerId] : undefined;
		const entry = isObject(cur) ? { ...cur } : {};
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
