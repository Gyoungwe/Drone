import {
	type AssistantMessage,
	type AssistantMessageEventStream,
	createAssistantMessageEventStream,
} from "@earendil-works/pi-ai";
import { extractExecutorErrorFromAssistant } from "../settings/provider-probe-error";

function toExecutorErrorMessage(message: AssistantMessage, errorText: string): AssistantMessage {
	return {
		...message,
		content: [],
		stopReason: "error",
		errorMessage: errorText,
	};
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
					const executorError = extractExecutorErrorFromAssistant(event.message);
					if (executorError) {
						const errorMessage = toExecutorErrorMessage(event.message, executorError);
						wrapped.push({ type: "error", reason: "error", error: errorMessage });
						wrapped.end(errorMessage);
						return;
					}
					wrapped.push(event);
					wrapped.end(event.message);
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
				const finalMessage = await upstream.result();
				const executorError = extractExecutorErrorFromAssistant(finalMessage);
				if (executorError) {
					const errorMessage = toExecutorErrorMessage(finalMessage, executorError);
					wrapped.push({ type: "error", reason: "error", error: errorMessage });
					wrapped.end(errorMessage);
					return;
				}
				wrapped.end(finalMessage);
			}
		} catch (error) {
			if (!terminated) {
				const detail = error instanceof Error ? error.message : String(error);
				const fallback: AssistantMessage = {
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
				wrapped.push({ type: "error", reason: "error", error: fallback });
				wrapped.end(fallback);
			}
		}
	})();
	return wrapped;
}
