import type { PermissionRequestMeta } from "../permissions/gate";
import type { EventBus, ExtensionContext } from "../session-engine/sdk";
import { getChildEventCaller } from "./child-event-bus";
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
	readonly approved: true;
	readonly deltaTokens: number;
	readonly planId?: string;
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
}): PiBotsBudgetExtendPayload {
	return {
		v: 1,
		sessionId: input.sessionId,
		approved: true,
		deltaTokens: input.deltaTokens,
		...(input.planId ? { planId: input.planId } : {}),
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

export interface AttachBudgetConfirmOptions {
	readonly boundSessionId?: () => string | undefined;
	readonly isChildSession?: (sessionId: string) => boolean;
}

type BudgetConfirmDecision = { approved: boolean; deltaTokens: number; reason?: string };

function sanitizePlanId(raw: unknown): string | undefined {
	if (typeof raw !== "string") return undefined;
	let cleaned = "";
	for (const ch of raw) {
		const code = ch.charCodeAt(0);
		cleaned += code < 0x20 || code === 0x7f ? " " : ch;
	}
	const normalized = cleaned.replaceAll(/\s+/gu, " ").trim().slice(0, 128);
	return normalized || undefined;
}

function resolveSuggestedDelta(raw: unknown): number | undefined {
	if (raw === undefined) return DEFAULT_BUDGET_EXTEND_TOKENS;
	if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw <= 0) return undefined;
	return Math.min(raw, MAX_BUDGET_EXTEND_TOKENS);
}

const denyBudgetConfirm = (reason: string) => ({
	ok: false as const,
	decision: { approved: false, deltaTokens: 0, reason },
});

function validateBudgetConfirmRequest(raw: BusPayload, options?: AttachBudgetConfirmOptions) {
	if (getChildEventCaller(raw) !== undefined) {
		return denyBudgetConfirm(
			"subagent-forbidden: child session cannot request budget extension confirmation",
		);
	}
	const sessionId = typeof raw.sessionId === "string" ? raw.sessionId.trim() : "";
	if (!sessionId) {
		return denyBudgetConfirm("invalid-budget-confirm-request: missing sessionId");
	}
	if (options?.isChildSession?.(sessionId)) {
		return denyBudgetConfirm(
			"subagent-forbidden: child session cannot request budget extension confirmation",
		);
	}
	const bound = options?.boundSessionId?.()?.trim();
	if (bound && sessionId !== bound) {
		return denyBudgetConfirm(
			"session-mismatch: budget confirmation sessionId does not match active host session",
		);
	}
	const deltaTokens = resolveSuggestedDelta(raw.suggestedDelta);
	if (deltaTokens === undefined) {
		return denyBudgetConfirm("invalid-budget-confirm-request: suggestedDelta must be a positive integer");
	}
	return {
		ok: true as const,
		sessionId,
		usedTokens: nonNegativeInt(raw.usedTokens) ?? 0,
		limitTokens: nonNegativeInt(raw.limitTokens) ?? DEFAULT_BUDGET_EXTEND_TOKENS,
		deltaTokens,
		planId: sanitizePlanId(raw.planId),
	};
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
): Promise<BudgetConfirmDecision> {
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

export function attachBudgetConfirm(
	bus: EventBus,
	confirm?: PiBotsBudgetConfirmFn,
	options?: AttachBudgetConfirmOptions,
): () => void {
	const inFlight = new Map<string, Promise<BudgetConfirmDecision>>();
	return bus.on(PI_BOTS_EVENTS.budgetExtension, (raw) => {
		if (!raw || typeof raw !== "object") return;
		if ((raw as BusPayload).approved === true) return;
		if (!isV1Reply(raw)) return;
		const validated = validateBudgetConfirmRequest(raw, options);
		if (!validated.ok) {
			raw.reply(validated.decision);
			return;
		}
		const { sessionId, usedTokens, limitTokens, deltaTokens, planId } = validated;
		const key = `${sessionId}\0${planId ?? ""}\0${limitTokens}\0${deltaTokens}`;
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
