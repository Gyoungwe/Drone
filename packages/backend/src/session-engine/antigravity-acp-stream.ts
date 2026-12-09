import {
	type AssistantMessage,
	type AssistantMessageEventStream,
	createAssistantMessageEventStream,
} from "@earendil-works/pi-ai";
import {
	extractExecutorErrorFromAssistant,
	isExecutorConstructionError,
} from "../settings/provider-probe-error";

export interface WrapAntigravityStreamOptions {
	/** Called when the stream hits a poisoned/half-initialized ACP executor error so warm connections can be evicted. */
	readonly onExecutorPoisoned?: () => Promise<void> | void;
}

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

async function notifyExecutorPoisoned(options?: WrapAntigravityStreamOptions): Promise<void> {
	if (!options?.onExecutorPoisoned) return;
	try {
		await options.onExecutorPoisoned();
	} catch {
		// Eviction cleanup must never mask the underlying stream error.
	}
}

async function emitTerminalMessage(
	wrapped: AssistantMessageEventStream,
	message: AssistantMessage,
	options: WrapAntigravityStreamOptions | undefined,
	doneEvent?: Extract<Parameters<AssistantMessageEventStream["push"]>[0], { type: "done" }>,
): Promise<void> {
	const executorError = extractExecutorErrorFromAssistant(message);
	if (executorError) {
		if (isExecutorConstructionError(executorError)) await notifyExecutorPoisoned(options);
		const errorMessage = toExecutorErrorMessage(message, executorError);
		wrapped.push({ type: "error", reason: "error", error: errorMessage });
		wrapped.end(errorMessage);
		return;
	}
	if (message.stopReason === "error" && isExecutorConstructionError(message.errorMessage)) {
		await notifyExecutorPoisoned(options);
	}
	if (doneEvent) wrapped.push(doneEvent);
	wrapped.end(message);
}

/**
 * Wrap an upstream `antigravity-acp` event stream so CLI/executor errors emitted as normal text
 * with `stopReason: "stop"` (e.g. `⚠ agent executor error: ...` or `⚠ failed to construct executor: ...`)
 * are converted into a standard `error` event and `stopReason: "error"` assistant message, evicting
 * poisoned warm ACP connections when executor construction fails.
 */
export function wrapAntigravityEventStream(
	upstream: AssistantMessageEventStream,
	options?: WrapAntigravityStreamOptions,
): AssistantMessageEventStream {
	const wrapped = createAssistantMessageEventStream();
	void (async () => {
		let terminated = false;
		try {
			for await (const event of upstream) {
				if (event.type === "done") {
					terminated = true;
					await emitTerminalMessage(wrapped, event.message, options, event);
					return;
				}
				if (event.type === "error") {
					terminated = true;
					if (isExecutorConstructionError(event.error.errorMessage)) {
						await notifyExecutorPoisoned(options);
					}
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
				await emitTerminalMessage(wrapped, settled, options);
			}
		} catch (error) {
			if (!terminated) {
				const detail = error instanceof Error ? error.message : String(error);
				if (isExecutorConstructionError(detail)) await notifyExecutorPoisoned(options);
				const fallback = makeFallbackErrorMessage(detail);
				wrapped.push({ type: "error", reason: "error", error: fallback });
				wrapped.end(fallback);
			}
		}
	})();
	return wrapped;
}
