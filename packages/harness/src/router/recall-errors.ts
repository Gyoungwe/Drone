import { scrubText } from "@gyoungwe/drone-contracts";
import type { RecallErrorKind } from "./recall-types.ts";

const TIMEOUT_MESSAGE_RE = /\b(timeout|timed?\s*out|deadline|etimedout)\b/i;
const ABORT_MESSAGE_RE = /\b(abort(?:ed)?|cancel(?:led|ed)?)\b/i;
const PARSE_MESSAGE_RE = /\b(json|parse|syntax|malformed|unexpected\s+token|schema)\b/i;

function scrubSingleLine(raw: string): string {
	const firstLine = raw.split(/[\r\n]/, 1)[0]?.trim() ?? "";
	return scrubText(firstLine, 160).trim();
}

function sanitizeClassifierDetail(errorMessage: unknown, fallback: string): string {
	const safeFallback = scrubSingleLine(fallback) || "unknown";
	if (typeof errorMessage !== "string" || !errorMessage.trim()) return safeFallback;
	return scrubSingleLine(errorMessage) || safeFallback;
}

export function createClassifierStopError(stopReason: string, errorMessage?: unknown): Error {
	const reason = typeof stopReason === "string" ? stopReason.trim().toLowerCase() : "";
	const rawDetail = typeof errorMessage === "string" && errorMessage.trim() ? errorMessage.trim() : reason;
	const safeDetail = sanitizeClassifierDetail(errorMessage, reason || "unknown");
	if (reason === "timeout") {
		const err = new Error(`Classifier timed out: ${safeDetail}`);
		err.name = "TimeoutError";
		return err;
	}
	if (reason === "aborted") {
		const isTimeout = TIMEOUT_MESSAGE_RE.test(rawDetail);
		const err = new Error(`Classifier ${isTimeout ? "timed out" : "aborted"}: ${safeDetail}`);
		err.name = isTimeout ? "TimeoutError" : "AbortError";
		return err;
	}
	if (reason === "length" || reason === "max_tokens") {
		const err = new SyntaxError(`Classifier output truncated (${reason}): ${safeDetail}`);
		err.name = "ParseError";
		return err;
	}
	if (reason === "error") {
		const err = new Error(`Classifier error: ${safeDetail}`);
		err.name = TIMEOUT_MESSAGE_RE.test(rawDetail)
			? "TimeoutError"
			: ABORT_MESSAGE_RE.test(rawDetail)
				? "AbortError"
				: PARSE_MESSAGE_RE.test(rawDetail)
					? "ParseError"
					: "ModelUnavailableError";
		return err;
	}
	return new Error(`Unexpected classifier stopReason: ${safeDetail}`);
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

export async function raceWithBudget<T>(
	promise: Promise<T>,
	remainingMs: number,
	signal?: AbortSignal,
): Promise<T | undefined> {
	if (signal?.aborted || !Number.isFinite(remainingMs) || remainingMs <= 0) {
		void promise.catch(() => undefined);
		return undefined;
	}
	let timer: ReturnType<typeof setTimeout> | undefined;
	let onAbort: (() => void) | undefined;
	try {
		return await Promise.race([
			promise,
			new Promise<undefined>((resolve) => {
				timer = setTimeout(() => resolve(undefined), remainingMs);
				timer.unref?.();
				if (signal) {
					onAbort = () => resolve(undefined);
					signal.addEventListener("abort", onAbort, { once: true });
				}
			}),
		]);
	} finally {
		if (timer) clearTimeout(timer);
		if (signal && onAbort) signal.removeEventListener("abort", onAbort);
	}
}
