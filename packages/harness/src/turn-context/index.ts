import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { TURN_META_ENTRY } from "@gyoungwe/drone-contracts";
import { getBudgetCoordinator, sampleContextBudget } from "../context-budget/sampler.ts";

export interface TurnMeta {
	mode?: string;
	provider?: string;
	model?: string;
	effort?: string;
	contextTokens?: number | null;
	contextWindow?: number | null;
}

export const TURN_CONTEXT_CUSTOM_TYPE = "drone:turn-context" as const;
export { TURN_META_ENTRY } from "@gyoungwe/drone-contracts";

export interface TurnContextOptions {
	now?: () => Date;
	timeZone?: () => string | undefined;
	getMode?: () => string | undefined;
}

/** Local date (YYYY-MM-DD) and timezone; avoids UTC day-boundary drift. */
export function localDate(now: Date, timeZone?: string): { date: string; timeZone: string } {
	const tz = timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone ?? "UTC";
	const parts = new Intl.DateTimeFormat("en-CA", {
		timeZone: tz,
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
	}).format(now);
	return { date: parts, timeZone: tz };
}

export function remainingTokens(
	used: number | null | undefined,
	window: number | null | undefined,
): number | null {
	if (used == null || !window || window <= 0) return null;
	return Math.max(0, window - used);
}

/** Short per-turn context note appended at the tail so prefix cache stays warm. */
export function turnContextNote(input: {
	usedTokens: number | null | undefined;
	contextWindow: number | null | undefined;
	now: Date;
	timeZone?: string;
}): string {
	const { date, timeZone } = localDate(input.now, input.timeZone);
	const left = remainingTokens(input.usedTokens, input.contextWindow);
	const ctx =
		left == null || !input.contextWindow
			? "context remaining: unknown"
			: `context remaining: ~${left} of ${input.contextWindow} tokens (${Math.round((left / input.contextWindow) * 100)}%)`;
	return `[turn] today ${date} (${timeZone}); ${ctx}. If remaining is low, wrap up or suggest /compact.`;
}

/**
 * Registers the per-turn context note (`context` hook) and appends `drone-turn-meta`
 * entries on `before_agent_start` for host trace derivation.
 */
export function registerTurnContext(pi: ExtensionAPI, options: TurnContextOptions = {}): void {
	pi.on("before_agent_start", (_event, ctx) => {
		try {
			const snapshot = sampleContextBudget(ctx);
			const meta: TurnMeta = {
				mode: options.getMode?.(),
				provider: ctx.model?.provider,
				model: ctx.model?.id,
				effort: pi.getThinkingLevel?.(),
				contextTokens: snapshot.usageTokens,
				contextWindow: snapshot.rawContextWindow || null,
			};
			pi.appendEntry(TURN_META_ENTRY, meta);
		} catch {
			// best effort
		}
		return undefined;
	});

	pi.on("context", (event, ctx) => {
		try {
			const coordinator = getBudgetCoordinator(pi);
			const sessionId = ctx.sessionManager?.getSessionId?.() ?? "";
			const evapSession = coordinator.getEvapSession(sessionId);
			const savings =
				evapSession?.mode === "evaporation" ? coordinator.peekEvapSavings(sessionId) : undefined;
			const snapshot = sampleContextBudget(ctx, {
				mode: evapSession?.mode ?? "off",
				evapBudgetTokens: evapSession?.config.budgetTokens,
				recentEvapSavedTokens: savings?.savedEstTokens,
			});
			const content = turnContextNote({
				usedTokens: snapshot.effectiveUsageTokens,
				contextWindow: snapshot.effectiveWindowTokens || null,
				now: options.now?.() ?? new Date(),
				timeZone: options.timeZone?.(),
			});
			const messages = event.messages.filter(
				(m) => !(m.role === "custom" && m.customType === TURN_CONTEXT_CUSTOM_TYPE),
			);
			return {
				messages: [
					...messages,
					{
						role: "custom" as const,
						customType: TURN_CONTEXT_CUSTOM_TYPE,
						display: false,
						content,
						details: undefined,
						timestamp: Date.now(),
					},
				],
			};
		} catch {
			return undefined;
		}
	});
}
