import type { SyncProviderModelsInput, SyncProviderModelsResult } from "@drone/shared";
import { REDACTED, redactSecrets } from "@gyoungwe/drone-contracts";
import {
	type BoundedResponse,
	followRedirects,
	type HttpsDownloadFetcher,
	readBoundedBytes,
} from "../https-download";
import { hasAsciiControlChars } from "../services/skill-url-parse";
import { isLocalInferenceEndpoint } from "../session/local-endpoint";
import { isPlainObject as isObject, type JsonObject } from "./json-record";
import { mergeSyncedModels, parseUpstreamModels } from "./provider-model-parser";

export { mergeSyncedModels, parseUpstreamModels, type SyncedUpstreamModel } from "./provider-model-parser";

export interface ProviderModelSyncDeps {
	builtinIds: ReadonlySet<string>;
	readAuth: () => Promise<JsonObject>;
	readModels: () => Promise<JsonObject>;
	updateModels: (mutator: (draft: JsonObject) => void) => Promise<unknown>;
	updateAuth: (mutator: (draft: JsonObject) => void) => Promise<unknown>;
	refreshLocalModels: () => Promise<void>;
	refreshNetworkModels?: (providerId: string) => Promise<void>;
	getModelCount: (providerId: string) => Promise<number>;
	fetchImpl?: typeof fetch;
	timeoutMs?: number;
}

export const SYNC_TIMEOUT_MS = 12_000;
export const LOCAL_SYNC_TIMEOUT_MS = 30_000;
const LOCAL_SYNC_PROVIDERS = new Set(["ollama", "lmstudio"]);
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_ERROR_BODY_BYTES = 8 * 1024;
const PROVIDER_ID_RE = /^[a-z0-9][a-z0-9-_]*$/i;
const LOCAL_CATALOG_ONLY = new Set(["google-ai-ultra"]);
const LOCAL_CATALOG_WITHOUT_OVERRIDE = new Set(["antigravity", "openai-codex", "github-copilot"]);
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
	let out = redactSecrets(text, undefined, REDACTED, { highEntropy: false });
	if (apiKey) out = out.replaceAll(apiKey, REDACTED);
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
	if (hasAsciiControlChars(baseUrl)) throw new Error("Base URL 包含非法控制字符");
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
			if (hasAsciiControlChars(location)) throw new Error("同步上游模型失败：重定向目标地址无效");
			let nextUrl: URL;
			try {
				nextUrl = new URL(location, current);
			} catch {
				throw new Error("同步上游模型失败：重定向目标地址无效");
			}
			if (nextUrl.protocol !== "http:" && nextUrl.protocol !== "https:")
				throw new Error("拒绝跳转到非 http(s) 协议");
			if (nextUrl.username || nextUrl.password) throw new Error("拒绝包含内嵌凭据的重定向");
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

async function readJsonPayload(res: BoundedResponse): Promise<{ ok: true; data: unknown } | { ok: false }> {
	const contentType = res.headers?.get("content-type")?.toLowerCase() ?? "";
	const bodyText = await readBoundedText(res, MAX_RESPONSE_BYTES, "上游模型列表响应超过 4 MB 上限");
	if (contentType && !contentType.includes("json")) {
		const trimmed = bodyText.trimStart();
		if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return { ok: false };
	}
	try {
		return { ok: true, data: JSON.parse(bodyText) as unknown };
	} catch {
		return { ok: false };
	}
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
	const canFallbackToV1 = !/\/v\d+(?:beta)?$/i.test(cleanBase);
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	try {
		let res = await fetchSameOrigin(`${cleanBase}/models`, parsed, headers, fetchImpl, controller.signal);
		let triedV1 = false;
		if (res.status === 404 && canFallbackToV1) {
			await res.body?.cancel().catch(() => undefined);
			triedV1 = true;
			res = await fetchSameOrigin(`${cleanBase}/v1/models`, parsed, headers, fetchImpl, controller.signal);
		}
		if (!res.ok) {
			const rawDetail = await readBoundedText(res, MAX_ERROR_BODY_BYTES, "").catch(() => "");
			const detail = scrubSecret(rawDetail, apiKey).trim().slice(0, 180);
			throw new Error(`同步上游模型失败（HTTP ${res.status}${detail ? `：${detail}` : ""}）`);
		}
		const firstParsed = await readJsonPayload(res);
		if (firstParsed.ok) return firstParsed.data;
		if (triedV1 || !canFallbackToV1) throw new Error("上游接口返回了无效的 JSON 响应");
		const fallbackRes = await fetchSameOrigin(
			`${cleanBase}/v1/models`,
			parsed,
			headers,
			fetchImpl,
			controller.signal,
		);
		if (!fallbackRes.ok) {
			const rawDetail = await readBoundedText(fallbackRes, MAX_ERROR_BODY_BYTES, "").catch(() => "");
			const detail = scrubSecret(rawDetail, apiKey).trim().slice(0, 180);
			throw new Error(`同步上游模型失败（HTTP ${fallbackRes.status}${detail ? `：${detail}` : ""}）`);
		}
		const fallbackParsed = await readJsonPayload(fallbackRes);
		if (!fallbackParsed.ok) throw new Error("上游接口返回了无效的 JSON 响应");
		return fallbackParsed.data;
	} catch (error) {
		if (controller.signal.aborted) {
			const seconds = Math.max(1, Math.round(timeoutMs / 1000));
			throw new Error(`同步上游模型列表超时（${seconds} 秒）`);
		}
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
	if (
		LOCAL_CATALOG_ONLY.has(providerId) ||
		(!draftBase && !storedBase && (LOCAL_CATALOG_WITHOUT_OVERRIDE.has(providerId) || (isBuiltin && !baseUrl)))
	) {
		await (deps.refreshNetworkModels ? deps.refreshNetworkModels(providerId) : deps.refreshLocalModels());
		const total = await deps.getModelCount(providerId);
		return { synced: total, total };
	}
	if (!baseUrl) throw new Error("请先填写 Base URL 后再同步上游模型列表");
	const authDoc = await deps.readAuth();
	const authEntry = Object.hasOwn(authDoc, providerId) ? authDoc[providerId] : undefined;
	const apiKey = resolveCredential(authEntry, input.apiKey);
	const api = input.api?.trim() || (typeof stored?.api === "string" ? stored.api : undefined);
	const isLocalEndpoint =
		LOCAL_SYNC_PROVIDERS.has(providerId.toLowerCase()) || isLocalInferenceEndpoint(baseUrl);
	const timeoutMs = deps.timeoutMs ?? (isLocalEndpoint ? LOCAL_SYNC_TIMEOUT_MS : SYNC_TIMEOUT_MS);
	const synced = parseUpstreamModels(
		await fetchUpstreamPayload(baseUrl, apiKey, api, deps.fetchImpl ?? fetch, timeoutMs),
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
