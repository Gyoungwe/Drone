import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export const RESEARCH_LEDGER_SUMMARY_TOPIC = "pi-inquiry:ledger-summary/v1";
const DEFAULT_LEDGER_SUMMARY_MAX_CHARS = 1200;
const DEFAULT_LEDGER_SUMMARY_TIMEOUT_MS = 150;

function extractSummaryText(value: unknown): string | undefined {
	if (typeof value === "string") {
		const trimmed = value.trim();
		return trimmed || undefined;
	}
	if (!value || typeof value !== "object") return undefined;
	const summary = (value as { summary?: unknown }).summary;
	if (typeof summary !== "string") return undefined;
	const trimmed = summary.trim();
	return trimmed || undefined;
}

/**
 * Query `pi-inquiry` for a compact research ledger summary over `pi.events`.
 * Safely degrades to `undefined` with zero blocking when no listener is registered
 * or no ledger exists in the workspace.
 */
export async function queryResearchLedgerSummary(
	pi: Pick<ExtensionAPI, "events">,
	maxChars = DEFAULT_LEDGER_SUMMARY_MAX_CHARS,
	timeoutMs = DEFAULT_LEDGER_SUMMARY_TIMEOUT_MS,
): Promise<string | undefined> {
	if (!pi.events || typeof pi.events.emit !== "function") return undefined;
	const replies: unknown[] = [];
	const reply = Object.freeze((value: unknown) => {
		replies.push(value);
	});
	try {
		pi.events.emit(RESEARCH_LEDGER_SUMMARY_TOPIC, Object.freeze({ v: 1, maxChars, reply }));
	} catch {
		return undefined;
	}
	if (replies.length === 0) return undefined;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<undefined>((resolve) => {
		timer = setTimeout(() => resolve(undefined), timeoutMs);
		timer.unref?.();
	});
	try {
		const resolved = await Promise.race([Promise.resolve(replies[0]), timeout]);
		return extractSummaryText(resolved);
	} catch {
		return undefined;
	} finally {
		if (timer !== undefined) clearTimeout(timer);
	}
}
