/**
 * Detect executor-level errors masquerading as normal assistant replies (e.g. `agy acp` emitting
 * `⚠ agent executor error: ...` with `stopReason: "stop"`), and optionally empty replies during
 * provider connectivity probes.
 */

const EXECUTOR_ERROR_RE = /^⚠\s*(?:agent executor error|error)\s*:(?:\s*([\s\S]*))?$/iu;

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

export interface ProviderProbePlan<TModel> {
	model: TModel | undefined;
	timeoutMs: number;
	timeoutLabel: string;
	reasoning?: "low";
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
		...(isAgy ? { reasoning: "low" as const } : {}),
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
