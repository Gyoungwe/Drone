import type { PermissionRequestMeta } from "../permissions/gate";
import type { EventBus, ExtensionContext } from "../session-engine/sdk";
import { PI_BOTS_EVENTS } from "./pi-bots-events";

export const DEFAULT_BUDGET_EXTEND_TOKENS = 2_000_000;
export const MAX_BUDGET_EXTEND_TOKENS = 20_000_000;

const BUDGET_DELTA_RE = /^\+([1-9]\d*)([mk])$/iu;

export type SwarmBudgetDeltaParseResult =
	| { readonly ok: true; readonly tokens: number; readonly label: string }
	| { readonly ok: false; readonly error: string };

export interface PiBotsSessionCompactedPayload {
	readonly v: 1;
	readonly sessionId: string;
	readonly compactedAt: number;
	readonly tokensBefore?: number;
	readonly tokensAfter?: number;
}

export interface PiBotsBudgetExtendPayload extends Record<string, unknown> {
	readonly v: 1;
	readonly sessionId: string;
	readonly deltaTokens: number;
	readonly planId?: string;
	readonly requestedAt: number;
}

export type PiBotsBudgetConfirmFn = (
	title: string,
	message: string,
	meta?: PermissionRequestMeta,
) => Promise<boolean>;

type BusPayload = Record<string, unknown>;

function isV1Reply(raw: unknown): raw is BusPayload & { reply: (value: unknown) => void } {
	return (
		Boolean(raw) &&
		typeof raw === "object" &&
		(raw as BusPayload).v === 1 &&
		typeof (raw as { reply?: unknown }).reply === "function"
	);
}

function nonNegativeInt(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : undefined;
}

export function formatTokenCount(tokens: number): string {
	return tokens.toLocaleString("en-US");
}

export function parseSwarmBudgetDelta(raw: string): SwarmBudgetDeltaParseResult {
	const trimmed = raw.trim();
	const match = BUDGET_DELTA_RE.exec(trimmed);
	if (!match) {
		return {
			ok: false,
			error: "Invalid budget delta: expected positive integer with unit +<N>m or +<N>k (e.g. +2m, +500k)",
		};
	}
	const amount = Number.parseInt(match[1] ?? "", 10);
	const unit = (match[2] ?? "").toLowerCase();
	const multiplier = unit === "m" ? 1_000_000 : 1_000;
	const tokens = amount * multiplier;
	if (!Number.isSafeInteger(tokens) || tokens <= 0 || tokens > MAX_BUDGET_EXTEND_TOKENS) {
		return {
			ok: false,
			error: `Budget delta exceeds single-extension limit of ${formatTokenCount(MAX_BUDGET_EXTEND_TOKENS)} tokens (+20m)`,
		};
	}
	return { ok: true, tokens, label: `+${amount}${unit}` };
}

export function buildBudgetExtendPayload(input: {
	sessionId: string;
	deltaTokens: number;
	planId?: string;
	requestedAt?: number;
}): PiBotsBudgetExtendPayload {
	return {
		v: 1,
		sessionId: input.sessionId,
		deltaTokens: input.deltaTokens,
		...(input.planId ? { planId: input.planId } : {}),
		requestedAt: input.requestedAt ?? Date.now(),
	};
}

export function emitSessionCompacted(
	bus: EventBus,
	event: unknown,
	ctx: Pick<ExtensionContext, "sessionManager" | "getContextUsage">,
	now: () => number = Date.now,
): PiBotsSessionCompactedPayload | undefined {
	const sessionId = ctx.sessionManager?.getSessionId?.()?.trim();
	if (!sessionId) return undefined;
	const entry =
		event && typeof event === "object"
			? (event as { compactionEntry?: { tokensBefore?: unknown } }).compactionEntry
			: undefined;
	const tokensBefore = nonNegativeInt(entry?.tokensBefore);
	let tokensAfter: number | undefined;
	try {
		tokensAfter = nonNegativeInt(ctx.getContextUsage?.()?.tokens);
	} catch {
		tokensAfter = undefined;
	}
	const payload: PiBotsSessionCompactedPayload = {
		v: 1,
		sessionId,
		compactedAt: now(),
		...(tokensBefore !== undefined ? { tokensBefore } : {}),
		...(tokensAfter !== undefined ? { tokensAfter } : {}),
	};
	try {
		bus.emit(PI_BOTS_EVENTS.sessionCompacted, payload);
	} catch {
		/* isolate extension bus listener errors from compaction hook */
	}
	return payload;
}

function resolveSuggestedDelta(raw: unknown): number {
	const parsed = nonNegativeInt(raw);
	if (!parsed || parsed <= 0) return DEFAULT_BUDGET_EXTEND_TOKENS;
	return Math.min(parsed, MAX_BUDGET_EXTEND_TOKENS);
}

function buildBudgetConfirmMessage(input: {
	sessionId: string;
	usedTokens: number;
	limitTokens: number;
	deltaTokens: number;
	planId?: string;
}): string {
	return [
		`子助手阶段 Token 预算已达软上限：${formatTokenCount(input.usedTokens)} / ${formatTokenCount(input.limitTokens)} tokens。`,
		...(input.planId ? [`关联研究计划：${input.planId}`] : []),
		`确认后将追加 +${formatTokenCount(input.deltaTokens)} tokens 额度继续当前协作，取消则停止本轮自动续额（仍可随时执行 /compact 或 /swarm budget +2m）。`,
	].join("\n");
}

async function resolveBudgetConfirm(
	confirm: PiBotsBudgetConfirmFn | undefined,
	input: {
		sessionId: string;
		usedTokens: number;
		limitTokens: number;
		deltaTokens: number;
		planId?: string;
	},
): Promise<{ approved: boolean; deltaTokens: number; reason?: string }> {
	if (!confirm) {
		return {
			approved: false,
			deltaTokens: 0,
			reason: "needs-confirmation: unattended run cannot extend subagent budget",
		};
	}
	try {
		const approved = await confirm(
			`子助手预算已达软上限（追加 +${formatTokenCount(input.deltaTokens)} tokens？）`,
			buildBudgetConfirmMessage(input),
			{ kind: "other", explicit: true, sessionOnly: true },
		);
		if (!approved) {
			return { approved: false, deltaTokens: 0, reason: "User declined subagent budget extension." };
		}
		return { approved: true, deltaTokens: input.deltaTokens };
	} catch (error: unknown) {
		return {
			approved: false,
			deltaTokens: 0,
			reason: error instanceof Error ? error.message : String(error),
		};
	}
}

export function attachBudgetConfirm(bus: EventBus, confirm?: PiBotsBudgetConfirmFn): () => void {
	const inFlight = new Map<string, Promise<{ approved: boolean; deltaTokens: number; reason?: string }>>();
	return bus.on(PI_BOTS_EVENTS.budgetConfirm, (raw) => {
		if (!isV1Reply(raw)) return;
		const sessionId = typeof raw.sessionId === "string" ? raw.sessionId.trim() : "";
		const usedTokens = nonNegativeInt(raw.usedTokens) ?? 0;
		const limitTokens = nonNegativeInt(raw.limitTokens) ?? DEFAULT_BUDGET_EXTEND_TOKENS;
		const deltaTokens = resolveSuggestedDelta(raw.suggestedDeltaTokens);
		const planId = typeof raw.planId === "string" && raw.planId.trim() ? raw.planId.trim() : undefined;
		const key = `${sessionId}\0${limitTokens}\0${deltaTokens}`;
		const existing = inFlight.get(key);
		if (existing) {
			raw.reply(existing);
			return;
		}
		const pending = resolveBudgetConfirm(confirm, {
			sessionId,
			usedTokens,
			limitTokens,
			deltaTokens,
			planId,
		}).finally(() => {
			if (inFlight.get(key) === pending) inFlight.delete(key);
		});
		inFlight.set(key, pending);
		raw.reply(pending);
	});
}
