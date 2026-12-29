import type { ContextEvent, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { estimateSyncTokens, sanitizeMemoryText, TURN_META_ENTRY } from "@gyoungwe/drone-contracts";
import {
	getBudgetCoordinator,
	mergeBudgetMaxTrigger,
	sampleContextBudget,
} from "../context-budget/sampler.ts";
import { normalizeProjectPath } from "../router/recall-memory-provider.ts";

export interface TurnMeta {
	mode?: string;
	provider?: string;
	model?: string;
	effort?: string;
	contextTokens?: number | null;
	contextWindow?: number | null;
}

export const TURN_CONTEXT_CUSTOM_TYPE = "drone:turn-context" as const;
export const MEMORY_LEDGER_CHANGED_CHANNEL = "drone:memory-ledger-changed/v1" as const;
export const MEMORY_SYNC_MAX_TOKENS = 180;
export const MEMORY_SYNC_MAX_CHARS = 360;
const MAX_BUFFERED_LEDGER_EVENTS = 64;

export { TURN_META_ENTRY } from "@gyoungwe/drone-contracts";

export interface MemoryLedgerChangedEvent {
	readonly version: number;
	readonly scope: "global" | "project" | "core_profile";
	readonly projectCwd?: string;
	readonly deltaSummary: string;
}

export interface TurnContextOptions {
	now?: () => Date;
	timeZone?: () => string | undefined;
	getMode?: () => string | undefined;
	getProjectCwd?: () => string | undefined;
	getMaxTriggerTokens?: () => number | null | undefined;
}

/** Local date (YYYY-MM-DD) and timezone; avoids UTC day-boundary drift. */
export function localDate(now: Date, timeZone?: string): { date: string; timeZone: string } {
	const tz = timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone ?? "UTC";
	const date = new Intl.DateTimeFormat("en-CA", {
		timeZone: tz,
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
	}).format(now);
	return { date, timeZone: tz };
}

export const remainingTokens = (
	used: number | null | undefined,
	window: number | null | undefined,
): number | null => (used == null || !window || window <= 0 ? null : Math.max(0, window - used));

export { estimateSyncTokens };

const fitsSyncBudget = (text: string): boolean =>
	text.length <= MEMORY_SYNC_MAX_CHARS && estimateSyncTokens(text) <= MEMORY_SYNC_MAX_TOKENS;

/** Formats pending memory ledger deltas into a single tail block <= 180 tokens. */
export function formatMemorySyncDiff(events: readonly MemoryLedgerChangedEvent[]): string | undefined {
	if (events.length === 0) return undefined;
	const maxVersion = events.reduce((acc, item) => Math.max(acc, item.version), 0);
	const prefix = `[记忆同步 v${maxVersion}: `;
	const kept: string[] = [];
	for (let i = 0; i < events.length; i += 1) {
		const rawSummary = events[i]?.deltaSummary ?? "";
		const summary = sanitizeMemoryText(rawSummary).replaceAll(/\s+/g, " ").trim();
		if (!summary) continue;
		const candidate = `${prefix}${[...kept, summary].join(" | ")}]`;
		if (fitsSyncBudget(candidate)) {
			kept.push(summary);
			continue;
		}
		const overflowNote = `等其余 ${events.length - i} 项变更（可调 memory_save list 查看）`;
		while (kept.length > 0) {
			const withOverflow = `${prefix}${kept.join(" | ")} | ${overflowNote}]`;
			if (fitsSyncBudget(withOverflow)) return withOverflow;
			kept.pop();
		}
		let clipped = summary;
		while (clipped.length > 12 && !fitsSyncBudget(`${prefix}${clipped}…]`)) clipped = clipped.slice(0, -8);
		const single = `${prefix}${clipped}…]`;
		return fitsSyncBudget(single) ? single : `${prefix}${overflowNote}]`;
	}
	return kept.length > 0 ? `${prefix}${kept.join(" | ")}]` : undefined;
}

function parseLedgerEvent(raw: unknown): MemoryLedgerChangedEvent | undefined {
	if (!raw || typeof raw !== "object") return undefined;
	const r = raw as Record<string, unknown>;
	const v = r.version;
	const version = typeof v === "number" && Number.isSafeInteger(v) && v > 0 ? v : 0;
	const scope = r.scope;
	const deltaSummary = typeof r.deltaSummary === "string" ? sanitizeMemoryText(r.deltaSummary).trim() : "";
	if (!version || !deltaSummary || (scope !== "global" && scope !== "project" && scope !== "core_profile")) {
		return undefined;
	}
	const projectCwd = typeof r.projectCwd === "string" ? r.projectCwd.trim() : "";
	return { version, scope, deltaSummary, ...(projectCwd ? { projectCwd } : {}) };
}

function matchesSessionScope(evt: MemoryLedgerChangedEvent, sessionCwd: string): boolean {
	if (evt.scope === "global") return true;
	if (evt.scope === "core_profile" && !evt.projectCwd) return true;
	if (!sessionCwd || !evt.projectCwd) return false;
	const normEvt = normalizeProjectPath(evt.projectCwd);
	return Boolean(normEvt && normEvt === sessionCwd);
}

/** Short per-turn context note appended at the tail so prefix cache stays warm. */
export function turnContextNote(input: {
	usedTokens: number | null | undefined;
	contextWindow: number | null | undefined;
	rawContextWindow?: number | null;
	softCapApplied?: boolean;
	now: Date;
	timeZone?: string;
	memorySyncDiff?: string;
}): string {
	const { date, timeZone } = localDate(input.now, input.timeZone);
	const left = remainingTokens(input.usedTokens, input.contextWindow);
	const softCapNote =
		input.softCapApplied && input.rawContextWindow && input.rawContextWindow !== input.contextWindow
			? `, soft cap of ${input.rawContextWindow}`
			: "";
	const ctx =
		left == null || !input.contextWindow
			? "context remaining: unknown"
			: `context remaining: ~${left} of ${input.contextWindow} tokens (${Math.round((left / input.contextWindow) * 100)}%${softCapNote})`;
	const base = `[turn] today ${date} (${timeZone}); ${ctx}. If remaining is low, wrap up or suggest /compact.`;
	return input.memorySyncDiff ? `${base}\n${input.memorySyncDiff}` : base;
}

function buildContextMessages(
	pi: ExtensionAPI,
	event: ContextEvent,
	ctx: ExtensionContext,
	bufferedEvents: readonly MemoryLedgerChangedEvent[],
	sessionWatermarks: Map<string, number>,
	options: TurnContextOptions,
) {
	try {
		const coordinator = getBudgetCoordinator(pi);
		const sessionId = ctx.sessionManager?.getSessionId?.() ?? "default";
		const evapSession = coordinator.getEvapSession(sessionId);
		const savings = evapSession?.mode === "evaporation" ? coordinator.peekEvapSavings(sessionId) : undefined;
		const snapshot = sampleContextBudget(ctx, {
			mode: evapSession?.mode ?? "off",
			evapBudgetTokens: evapSession?.config.budgetTokens,
			recentEvapSavedTokens: savings?.savedEstTokens,
			budget: mergeBudgetMaxTrigger(undefined, options.getMaxTriggerTokens),
		});
		const rawCwd = (ctx as { cwd?: string }).cwd ?? options.getProjectCwd?.() ?? "";
		const sessionCwd = rawCwd ? normalizeProjectPath(rawCwd) : "";
		const appliedVersion = sessionWatermarks.get(sessionId) ?? 0;
		const pending = bufferedEvents
			.filter((evt) => evt.version > appliedVersion && matchesSessionScope(evt, sessionCwd))
			.sort((a, b) => a.version - b.version);
		const memorySyncDiff = formatMemorySyncDiff(pending);
		const lastPending = pending.at(-1);
		if (lastPending) sessionWatermarks.set(sessionId, lastPending.version);
		const content = turnContextNote({
			usedTokens: snapshot.effectiveUsageTokens,
			contextWindow: snapshot.effectiveWindowTokens || null,
			rawContextWindow: snapshot.rawContextWindow || null,
			softCapApplied: snapshot.softCapApplied,
			now: options.now?.() ?? new Date(),
			timeZone: options.timeZone?.(),
			memorySyncDiff,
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
}

/**
 * Registers the per-turn context note (`context` hook), multi-window tail memory sync diff
 * (`drone:memory-ledger-changed/v1`), and `drone-turn-meta` entries on `before_agent_start`.
 */
export function registerTurnContext(pi: ExtensionAPI, options: TurnContextOptions = {}): void {
	const bufferedEvents: MemoryLedgerChangedEvent[] = [];
	const sessionWatermarks = new Map<string, number>();

	const offLedger = (
		pi.events as { on?: (ch: string, fn: (raw: unknown) => void) => (() => void) | undefined } | undefined
	)?.on?.(MEMORY_LEDGER_CHANGED_CHANNEL, (raw: unknown) => {
		const evt = parseLedgerEvent(raw);
		if (!evt) return;
		bufferedEvents.push(evt);
		if (bufferedEvents.length > MAX_BUFFERED_LEDGER_EVENTS) {
			bufferedEvents.splice(0, bufferedEvents.length - MAX_BUFFERED_LEDGER_EVENTS);
		}
	});
	pi.on("session_shutdown", () => {
		if (typeof offLedger === "function") offLedger();
		bufferedEvents.length = 0;
		sessionWatermarks.clear();
	});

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

	pi.on("context", (event, ctx) =>
		buildContextMessages(pi, event, ctx, bufferedEvents, sessionWatermarks, options),
	);
}
