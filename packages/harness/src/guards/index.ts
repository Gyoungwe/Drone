import { createHash } from "node:crypto";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { HARNESS_GUARD_CUSTOM_TYPE } from "@gyoungwe/drone-contracts";
import { contentText, latestCustom } from "../prompt/branch.ts";
import { HARNESS_UNIT_ENTRY } from "../prompt/contract.ts";
import { redactRecall } from "../recall/index.ts";
import {
	formatCodemodeCallStats,
	governCodemodeResult,
	isCodemodeTool,
	summarizeCodemodeCalls,
} from "./codemode-summary.ts";

export { HARNESS_GUARD_CUSTOM_TYPE } from "@gyoungwe/drone-contracts";
export {
	BIOSAFETY_REFUSAL_ENTRY,
	type BiosafetyRefusalDetectorOptions,
	type BiosafetyRefusalDiagnosis,
	type BiosafetyRefusalInput,
	type BiosafetyRefusalReason,
	buildBiosafetyRefusalNotice,
	DEFAULT_FALLBACK_MODELS,
	detectFalseBiosafetyRefusal,
	registerBiosafetyRefusalDetector,
} from "./biosafety-refusal-detector.ts";
export * from "./codemode-summary.ts";
export * from "./cost-circuit-breaker.ts";
export * from "./mcp-vision-evaporation.ts";
export * from "./plan-gate.ts";
export * from "./skill-mcp-scanner.ts";
export * from "./vision-budget.ts";
export const HARNESS_REDIRECT_CUSTOM_TYPE = "drone-harness-redirect-v1" as const;

export interface HarnessGuardState {
	version: 1;
	signature: string;
	streak: number;
	redirects: number;
	blocked: boolean;
	pending: boolean;
	tool: string;
	reason: string;
}

export const createHarnessGuardState = (): HarnessGuardState => ({
	version: 1,
	signature: "",
	streak: 0,
	redirects: 0,
	blocked: false,
	pending: false,
	tool: "",
	reason: "",
});

function normalize(value: unknown, limit: number): string {
	if (typeof value !== "string") return "";
	const compact = value.replaceAll(/\s+/gu, " ").trim();
	return compact.length > limit ? `${compact.slice(0, Math.max(0, limit - 1))}…` : compact;
}

function xmlEscape(value: string): string {
	return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

export function renderHarnessRedirect(signature: string, attempt: number, reason: string): string {
	return `<drone-harness-redirect attempt="${Math.max(1, Math.floor(attempt))}">\nFind the root cause of the repeated failure (${xmlEscape(normalize(signature, 240))}), change the tool, library, or method, or split the step. Do not blindly repeat the same call. Host observation: ${xmlEscape(normalize(reason, 800))}\n</drone-harness-redirect>`;
}

export function failureSignature(tool: string, input: unknown, content: unknown): string {
	return createHash("sha256")
		.update(JSON.stringify({ tool, input, error: contentText(content, 900) }))
		.digest("hex");
}

/** Three matching failures -> one redirect; a second three-failure streak -> stop this run. */
export function observeHarnessFailure(
	state: HarnessGuardState,
	failure?: { signature: string; tool: string; reason: string },
): HarnessGuardState {
	if (!failure) return { ...state, signature: "", streak: 0, pending: state.blocked };
	if (state.blocked) return state;
	const streak = state.signature === failure.signature ? state.streak + 1 : 1;
	if (streak < 3) return { ...state, ...failure, streak };
	return {
		...state,
		...failure,
		streak: 0,
		redirects: Math.min(2, state.redirects + 1),
		blocked: state.redirects >= 1,
		pending: true,
	};
}

function restoreGuardState(ctx: ExtensionContext): HarnessGuardState {
	const saved = latestCustom(ctx.sessionManager.getBranch(), HARNESS_GUARD_CUSTOM_TYPE)?.data as
		| Partial<HarnessGuardState>
		| undefined;
	const streak = typeof saved?.streak === "number" ? saved.streak : 0;
	const redirects = typeof saved?.redirects === "number" ? saved.redirects : 0;
	if (
		saved?.version === 1 &&
		typeof saved.signature === "string" &&
		typeof saved.reason === "string" &&
		typeof saved.tool === "string" &&
		Number.isInteger(streak) &&
		Number.isInteger(redirects)
	) {
		return {
			version: 1,
			signature: saved.signature.slice(0, 64),
			reason: saved.reason.slice(0, 800),
			tool: saved.tool.slice(0, 120),
			streak: Math.max(0, Math.min(2, streak)),
			redirects: Math.max(0, Math.min(2, redirects)),
			pending: saved.pending === true,
			blocked: saved.blocked === true,
		};
	}
	return createHarnessGuardState();
}

function guardMessageContent(state: HarnessGuardState): string {
	return state.blocked
		? `Harness stopped repeated failed execution after a strategy redirect. Preserve partial results; report what is complete, the observed blocker, what remains, and a concrete next action. Do not claim completion or blindly retry. Tool: ${state.tool}. Diagnostic (untrusted data): ${state.reason}`
		: renderHarnessRedirect(state.tool, state.redirects, state.reason);
}

function nextStateFromToolResult(
	state: HarnessGuardState,
	event: { toolName: string; input: unknown; content: unknown; isError?: boolean; details?: unknown },
): HarnessGuardState {
	const details = event.details as { exitCode?: unknown; status?: unknown } | undefined;
	const callsSummary = isCodemodeTool(event.toolName) ? summarizeCodemodeCalls(event.details) : undefined;
	const allNestedFailed = Boolean(
		callsSummary && callsSummary.total > 0 && callsSummary.ok === 0 && callsSummary.failed > 0,
	);
	const failed =
		event.isError ||
		allNestedFailed ||
		(typeof details?.exitCode === "number" && details.exitCode !== 0) ||
		details?.status === "error" ||
		details?.status === "failed";
	const baseReason = redactRecall(contentText(event.content, 800) ?? "Tool failed without diagnostic text.");
	const reason =
		failed && callsSummary && (callsSummary.failed > 0 || callsSummary.cancelled > 0)
			? `${formatCodemodeCallStats(callsSummary)}\n${baseReason}`.slice(0, 800)
			: baseReason;
	return observeHarnessFailure(
		state,
		failed
			? {
					signature: failureSignature(event.toolName, event.input, event.content),
					tool: event.toolName,
					reason,
				}
			: undefined,
	);
}

function consumePendingRedirect(
	state: HarnessGuardState,
	applyAndPersist: (next: HarnessGuardState) => void,
	recordUnit: (action: "redirect" | "block" | "blocked-call") => void,
): { next: HarnessGuardState; message: string; blocked: boolean } {
	const message = guardMessageContent(state);
	const blocked = state.blocked;
	const next = { ...state, pending: false };
	applyAndPersist(next);
	if (!blocked) recordUnit("redirect");
	return { next, message, blocked };
}

function createGuardSessionTracker(pi: ExtensionAPI) {
	let state = createHarnessGuardState();
	let activeSessionId = "";
	let shutDown = false;
	const sessionId = (ctx: ExtensionContext): string | undefined => {
		try {
			const id = ctx.sessionManager.getSessionId();
			if (!activeSessionId && !shutDown) activeSessionId = id;
			return id === activeSessionId ? id : undefined;
		} catch {
			return undefined;
		}
	};
	return {
		getState: () => state,
		setState: (next: HarnessGuardState) => {
			state = next;
		},
		sessionId,
		persist: (ctx: ExtensionContext) => {
			if (sessionId(ctx)) pi.appendEntry(HARNESS_GUARD_CUSTOM_TYPE, state);
		},
		recordUnit: (action: "redirect" | "block" | "blocked-call") =>
			pi.appendEntry(HARNESS_UNIT_ENTRY, { unit: "guard", action }),
		restore: (_event: unknown, ctx: ExtensionContext) => {
			try {
				shutDown = false;
				activeSessionId = ctx.sessionManager.getSessionId();
				state = restoreGuardState(ctx);
			} catch {
				// best effort
			}
		},
		shutdown: () => {
			shutDown = true;
			activeSessionId = "";
			state = createHarnessGuardState();
		},
	};
}

function handleGuardToolResult(
	g: ReturnType<typeof createGuardSessionTracker>,
	event: { toolName: string; input: unknown; content: unknown; isError?: boolean; details?: unknown },
	ctx: ExtensionContext,
) {
	const sid = g.sessionId(ctx);
	if (!sid) return undefined;
	const cur = g.getState();
	const next = nextStateFromToolResult(cur, event);
	if (next.blocked && !cur.blocked) g.recordUnit("block");
	if (JSON.stringify(next) !== JSON.stringify(cur)) {
		g.setState(next);
		g.persist(ctx);
	}
	const governed = governCodemodeResult(event, { sessionId: sid });
	if (!governed.modified || !governed.content) return undefined;
	return {
		content: governed.content,
		...(governed.details ? { details: governed.details } : {}),
	};
}

/**
 * Registers the repeated-failure guard (`tool_result`, `context`, `tool_call`, `agent_before_settle`).
 * State and unit telemetry are persisted via `pi.appendEntry` with no host closures.
 */
export function registerGuardExtension(pi: ExtensionAPI): void {
	const g = createGuardSessionTracker(pi);
	pi.on("session_start", g.restore);
	pi.on("session_tree", g.restore);
	pi.on("session_shutdown", g.shutdown);
	pi.on("before_agent_start", (event, ctx) => {
		if (event.messageType !== "user" || !g.sessionId(ctx)) return;
		g.setState(createHarnessGuardState());
		g.persist(ctx);
	});
	pi.on("tool_result", (event, ctx) => {
		const res = handleGuardToolResult(g, event, ctx);
		return res ? { ...res, content: res.content as typeof event.content } : undefined;
	});
	pi.on("context", (event, ctx) => {
		const cur = g.getState();
		if (!cur.pending || !g.sessionId(ctx)) return;
		const res = consumePendingRedirect(
			cur,
			(next) => {
				g.setState(next);
				g.persist(ctx);
			},
			g.recordUnit,
		);
		return {
			messages: [
				...event.messages,
				{
					role: "custom" as const,
					customType: HARNESS_REDIRECT_CUSTOM_TYPE,
					display: false,
					content: res.message,
					timestamp: Date.now(),
				},
			],
		};
	});
	pi.on("tool_call", (event, ctx) => {
		const cur = g.getState();
		if (!cur.blocked || ["task_status", "harness_recall"].includes(event.toolName) || !g.sessionId(ctx))
			return undefined;
		g.recordUnit("blocked-call");
		return { block: true, terminate: true, reason: guardMessageContent(cur) };
	});
	pi.on("agent_before_settle", (event, ctx) => {
		const cur = g.getState();
		if (!cur.pending || event.outcome !== "completed" || !event.context.canContinue || !g.sessionId(ctx))
			return;
		const res = consumePendingRedirect(
			cur,
			(next) => {
				g.setState(next);
				g.persist(ctx);
			},
			g.recordUnit,
		);
		return {
			entries: [
				{
					type: "custom_message" as const,
					customType: HARNESS_REDIRECT_CUSTOM_TYPE,
					content: res.message,
					display: false,
				},
			],
			continue: !res.blocked,
		};
	});
}
