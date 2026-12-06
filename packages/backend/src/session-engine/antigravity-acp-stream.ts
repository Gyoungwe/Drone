import {
	type AssistantMessage,
	type AssistantMessageEventStream,
	createAssistantMessageEventStream,
} from "@earendil-works/pi-ai";
import { extractExecutorErrorFromAssistant } from "../settings/provider-probe-error";

const UNRESOLVED_RESULT = Symbol("unresolved-stream-result");
const STREAM_ENDED_MSG = "Antigravity ACP stream ended without completing the response";

function toExecutorErrorMessage(message: AssistantMessage, errorText: string): AssistantMessage {
	return {
		...message,
		content: [],
		stopReason: "error",
		errorMessage: errorText,
	};
}

function makeFallbackErrorMessage(detail: string): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: "antigravity-acp",
		provider: "antigravity-acp",
		model: "",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "error",
		errorMessage: detail,
		timestamp: Date.now(),
	};
}

function emitTerminalMessage(
	wrapped: AssistantMessageEventStream,
	message: AssistantMessage,
	doneEvent?: Extract<Parameters<AssistantMessageEventStream["push"]>[0], { type: "done" }>,
): void {
	const executorError = extractExecutorErrorFromAssistant(message);
	if (executorError) {
		const errorMessage = toExecutorErrorMessage(message, executorError);
		wrapped.push({ type: "error", reason: "error", error: errorMessage });
		wrapped.end(errorMessage);
		return;
	}
	if (doneEvent) wrapped.push(doneEvent);
	wrapped.end(message);
}

/**
 * Wrap an upstream `antigravity-acp` event stream so CLI/executor errors emitted as normal text
 * with `stopReason: "stop"` (e.g. `⚠ agent executor error: ...`) are converted into a standard
 * `error` event and `stopReason: "error"` assistant message.
 */
export function wrapAntigravityEventStream(
	upstream: AssistantMessageEventStream,
): AssistantMessageEventStream {
	const wrapped = createAssistantMessageEventStream();
	void (async () => {
		let terminated = false;
		try {
			for await (const event of upstream) {
				if (event.type === "done") {
					terminated = true;
					emitTerminalMessage(wrapped, event.message, event);
					return;
				}
				if (event.type === "error") {
					terminated = true;
					wrapped.push(event);
					wrapped.end(event.error);
					return;
				}
				wrapped.push(event);
			}
			if (!terminated) {
				// Avoid hanging forever if upstream called `end()` without a terminal event or result.
				const settled = await Promise.race([
					upstream.result(),
					Promise.resolve().then((): typeof UNRESOLVED_RESULT => UNRESOLVED_RESULT),
				]);
				if (settled === UNRESOLVED_RESULT) {
					const fallback = makeFallbackErrorMessage(STREAM_ENDED_MSG);
					wrapped.push({ type: "error", reason: "error", error: fallback });
					wrapped.end(fallback);
					return;
				}
				emitTerminalMessage(wrapped, settled);
			}
		} catch (error) {
			if (!terminated) {
				const detail = error instanceof Error ? error.message : String(error);
				const fallback = makeFallbackErrorMessage(detail);
				wrapped.push({ type: "error", reason: "error", error: fallback });
				wrapped.end(fallback);
			}
		}
	})();
	return wrapped;
}
