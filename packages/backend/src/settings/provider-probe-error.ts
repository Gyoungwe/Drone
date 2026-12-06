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

/**
 * Extract an executor error string from an assistant message whose text is solely a CLI/executor
 * warning payload, or report an empty reply when `requireNonEmptyReply` is set.
 */
export function extractExecutorErrorFromAssistant(
	message: AssistantProbeMessageLike,
	options?: ExtractExecutorErrorOptions,
): string | undefined {
	if (!Array.isArray(message.content)) return undefined;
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
