/**
 * Detect executor-level errors masquerading as normal assistant replies (e.g. `agy acp` emitting
 * `⚠ agent executor error: ...` with `stopReason: "stop"`), and optionally empty replies during
 * provider connectivity probes.
 */

import { isPlainObject as isRecord } from "./json-record";

const EXECUTOR_ERROR_RE = /^⚠\s*(?:agent executor error|error)\s*:(?:\s*([\s\S]*))?$/iu;
const CONSTRUCT_EXECUTOR_ERROR_RE = /^⚠\s*(failed to construct executor\s*:[\s\S]*)$/iu;
const EXECUTOR_CONSTRUCTION_MATCH_RE = /failed to construct executor/iu;

/** Detect half-initialized ACP executor errors (e.g. `failed to construct executor: plan model not specified`). */
export function isExecutorConstructionError(text: string | undefined): boolean {
	return typeof text === "string" && EXECUTOR_CONSTRUCTION_MATCH_RE.test(text);
}

export interface AssistantProbeMessageLike {
	stopReason?: string;
	errorMessage?: string;
	content?: unknown;
}

export interface ExtractExecutorErrorOptions {
	requireNonEmptyReply?: boolean;
}

function inspectAssistantContent(content: unknown): { combinedText: string; hasToolCall: boolean } {
	if (typeof content === "string") return { combinedText: content.trim(), hasToolCall: false };
	if (!Array.isArray(content)) return { combinedText: "", hasToolCall: false };
	const parts: string[] = [];
	let hasToolCall = false;
	for (const block of content) {
		if (!block || typeof block !== "object") continue;
		const record = block as { type?: unknown; text?: unknown };
		if (record.type === "text" && typeof record.text === "string") {
			parts.push(record.text);
		} else if (record.type === "toolCall") {
			hasToolCall = true;
		}
	}
	return { combinedText: parts.join("").trim(), hasToolCall };
}

const DEFAULT_PROBE_TIMEOUT_MS = 15_000;
const ANTIGRAVITY_PROBE_TIMEOUT_MS = 60_000;
const OPENAI_CODEX_PROBE_MODELS = ["gpt-6.1-sol", "gpt-6-sol", "gpt-6-astra"] as const;
const ANTIGRAVITY_ACP_PROBE_MODELS = ["gemini-4-hydrogen", "gemini-4-neon", "gemini-4-carbon"] as const;

export interface ThinkingModelLike {
	id?: string;
	api?: string;
	provider?: string;
	baseUrl?: string;
	reasoning?: boolean;
	compat?: { thinkingFormat?: string; supportsReasoningEffort?: boolean } | Record<string, unknown>;
	thinkingLevelMap?: { off?: string | null } | Record<string, unknown>;
}

export interface DisableThinkingStreamOptions {
	reasoning: undefined;
	onPayload: (payload: unknown, model?: unknown) => unknown;
}

const LOCAL_OPENAI_PROVIDER_RE = /^(?:strata|ollama|local|lmstudio|vllm|llamacpp)$/i;
const PRIVATE_HOST_RE =
	/^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\]|[^/:]+\.local|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(?:1[6-9]|2\d|3[01])\.\d+\.\d+)(?::\d+)?(?:\/|$)/i;

function isOfficialOpenAIEndpoint(model: ThinkingModelLike | undefined): boolean {
	if (!model) return false;
	if (model.provider === "openai") return true;
	return typeof model.baseUrl === "string" && model.baseUrl.toLowerCase().includes("api.openai.com");
}

function isLocalOpenAIEndpoint(model: ThinkingModelLike): boolean {
	const provider = typeof model.provider === "string" ? model.provider : "";
	const baseUrl = typeof model.baseUrl === "string" ? model.baseUrl : "";
	return LOCAL_OPENAI_PROVIDER_RE.test(provider) || PRIVATE_HOST_RE.test(baseUrl);
}

function hasExplicitThinkingControl(payload: Record<string, unknown>): boolean {
	if (
		"enable_thinking" in payload ||
		"thinking" in payload ||
		"reasoning" in payload ||
		"reasoning_effort" in payload
	) {
		return true;
	}
	return isRecord(payload.chat_template_kwargs) && "enable_thinking" in payload.chat_template_kwargs;
}

/**
 * Ensure short-budget OpenAI-compatible requests (Strata / llama.cpp / vLLM / Qwen) explicitly
 * turn off thinking when configured via `compat.thinkingFormat` or targeting a local/private server,
 * while leaving strict cloud OpenAI-compatible endpoints (OpenAI, Groq, DeepSeek, xAI, etc.) untouched
 * so unknown fields never trigger HTTP 400.
 */
export function disableThinkingOnPayload(payload: unknown, model?: unknown): unknown {
	if (!isRecord(payload)) return undefined;
	const target = isRecord(model) ? (model as ThinkingModelLike) : undefined;
	if (target?.api !== "openai-completions" || isOfficialOpenAIEndpoint(target)) return undefined;
	if (hasExplicitThinkingControl(payload)) return undefined;
	const compat = isRecord(target.compat) ? target.compat : undefined;
	const format = compat?.thinkingFormat;
	if (format === "qwen") {
		return { ...payload, enable_thinking: false };
	}
	if (format === "qwen-chat-template") {
		const existing = isRecord(payload.chat_template_kwargs) ? payload.chat_template_kwargs : {};
		return { ...payload, chat_template_kwargs: { ...existing, enable_thinking: false } };
	}
	if (format === "deepseek" || format === "zai") {
		return { ...payload, thinking: { type: "disabled" } };
	}
	if (format === "together") {
		return { ...payload, reasoning: { enabled: false } };
	}
	if (format === "openrouter") {
		return { ...payload, reasoning: { effort: "none" } };
	}
	if (format === "openai") {
		if (compat?.supportsReasoningEffort === false) return undefined;
		const levelMap = isRecord(target.thinkingLevelMap) ? target.thinkingLevelMap : undefined;
		if (levelMap && typeof levelMap.off !== "string") return undefined;
		return { ...payload, reasoning_effort: typeof levelMap?.off === "string" ? levelMap.off : "none" };
	}
	if (format !== undefined || !isLocalOpenAIEndpoint(target)) return undefined;
	const existing = isRecord(payload.chat_template_kwargs) ? payload.chat_template_kwargs : {};
	return {
		...payload,
		enable_thinking: false,
		chat_template_kwargs: { ...existing, enable_thinking: false },
	};
}

/**
 * Build Pi SDK `completeSimple` options that explicitly disable thinking/CoT for short-budget calls
 * (session summaries, connectivity probes): `reasoning: undefined` disables thinking across Anthropic,
 * Google, Bedrock, OpenAI Codex, and configured OpenAI-compatible adapters, while `onPayload` guarantees
 * local OpenAI-compatible servers (Strata/llama.cpp/vLLM) receive an explicit thinking-off parameter.
 */
export function disableThinkingOptions(model?: ThinkingModelLike): DisableThinkingStreamOptions {
	return {
		reasoning: undefined,
		onPayload: (payload, target) => disableThinkingOnPayload(payload, target ?? model),
	};
}

export interface ProviderProbePlan<TModel> {
	model: TModel | undefined;
	timeoutMs: number;
	timeoutLabel: string;
	reasoning: "low" | undefined;
	onPayload?: (payload: unknown, model?: unknown) => unknown;
}

export function planProviderProbe<TModel extends { id: string }>(
	providerId: string,
	models: readonly TModel[],
	explicitModel?: TModel,
): ProviderProbePlan<TModel> {
	const preferred =
		providerId === "openai-codex"
			? OPENAI_CODEX_PROBE_MODELS
			: providerId === "antigravity-acp"
				? ANTIGRAVITY_ACP_PROBE_MODELS
				: undefined;
	const model =
		explicitModel ??
		(preferred
			? preferred.map((id) => models.find((candidate) => candidate.id === id)).find(Boolean)
			: undefined) ??
		models[0];
	const isAgy = providerId === "antigravity-acp";
	const timeoutMs = isAgy ? ANTIGRAVITY_PROBE_TIMEOUT_MS : DEFAULT_PROBE_TIMEOUT_MS;
	return {
		model,
		timeoutMs,
		timeoutLabel: `连接测试超时（${Math.round(timeoutMs / 1000)} 秒）`,
		...(isAgy
			? { reasoning: "low" as const }
			: disableThinkingOptions(model as ThinkingModelLike | undefined)),
	};
}

/**
 * Extract an executor error string from an assistant message whose text is solely a CLI/executor
 * warning payload, or report an empty reply when `requireNonEmptyReply` is set.
 */
export function extractExecutorErrorFromAssistant(
	message: AssistantProbeMessageLike,
	options?: ExtractExecutorErrorOptions,
): string | undefined {
	if (message.content === undefined) return undefined;
	const { combinedText, hasToolCall } = inspectAssistantContent(message.content);
	if (!hasToolCall && combinedText.length > 0) {
		const constructMatched = CONSTRUCT_EXECUTOR_ERROR_RE.exec(combinedText);
		if (constructMatched?.[1]) {
			return constructMatched[1].trim();
		}
		const matched = EXECUTOR_ERROR_RE.exec(combinedText);
		if (matched) {
			const detail = matched[1]?.trim();
			return detail && detail.length > 0 ? detail : combinedText;
		}
	}
	if (options?.requireNonEmptyReply && !combinedText && !hasToolCall && message.stopReason !== "length") {
		return "模型未返回有效内容";
	}
	return undefined;
}
