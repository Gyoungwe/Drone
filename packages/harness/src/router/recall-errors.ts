import type { RecallErrorKind } from "./recall-types.ts";

export function classifyRecallError(error: unknown): RecallErrorKind {
	if (!(error instanceof Error)) return "unknown";
	if (error.name === "AbortError" || error.name === "AbortErrorException") return "aborted";
	if (error.name === "TimeoutError" || error.name === "TimeoutException") return "timeout";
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
