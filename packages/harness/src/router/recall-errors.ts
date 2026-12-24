import type { RecallErrorKind } from "./recall-types.ts";

const TIMEOUT_MESSAGE_RE = /\b(timeout|timed?\s*out|deadline|etimedout)\b/i;
const PARSE_MESSAGE_RE = /\b(json|parse|syntax|malformed|unexpected\s+token|schema)\b/i;

export function createClassifierStopError(stopReason: string, errorMessage?: unknown): Error {
	const detail = typeof errorMessage === "string" && errorMessage.trim() ? errorMessage.trim() : stopReason;
	if (stopReason === "aborted") {
		const isTimeout = TIMEOUT_MESSAGE_RE.test(detail);
		const err = new Error(`Classifier ${isTimeout ? "timed out" : "aborted"}: ${detail}`);
		err.name = isTimeout ? "TimeoutError" : "AbortError";
		return err;
	}
	if (stopReason === "error") {
		const err = new Error(`Classifier error: ${detail}`);
		err.name = TIMEOUT_MESSAGE_RE.test(detail)
			? "TimeoutError"
			: PARSE_MESSAGE_RE.test(detail)
				? "ParseError"
				: "ModelUnavailableError";
		return err;
	}
	const err = new SyntaxError(`Invalid classifier stopReason: ${detail}`);
	err.name = "ParseError";
	return err;
}

export function classifyRecallError(error: unknown): RecallErrorKind {
	if (!(error instanceof Error)) return "unknown";
	if (error.name === "TimeoutError" || error.name === "TimeoutException") return "timeout";
	if (error.name === "AbortError" || error.name === "AbortErrorException") {
		return TIMEOUT_MESSAGE_RE.test(error.message) ? "timeout" : "aborted";
	}
	if (error.name === "ModelUnavailableError") return "model_unavailable";
	if (error instanceof SyntaxError || error.name === "ParseError") return "parse_error";
	return "unknown";
}

export async function raceWithBudget<T>(promise: Promise<T>, remainingMs: number): Promise<T | undefined> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			promise,
			new Promise<undefined>((resolve) => {
				timer = setTimeout(() => resolve(undefined), Math.max(1, remainingMs));
			}),
		]);
	} finally {
		if (timer) clearTimeout(timer);
	}
}
