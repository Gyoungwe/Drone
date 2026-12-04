import { createHash } from "node:crypto";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { contentText, latestCustom } from "../prompt/branch.ts";
import { HARNESS_UNIT_ENTRY } from "../prompt/contract.ts";
import { redactRecall } from "../recall/index.ts";

export const HARNESS_GUARD_CUSTOM_TYPE = "drone-harness-guard-v1" as const;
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
	const compact = value.replace(/\s+/gu, " ").trim();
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

/**
 * Registers the repeated-failure guard (`tool_result`, `context`, `tool_call`, `agent_before_settle`).
 * State and unit telemetry are persisted via `pi.appendEntry` with no host closures.
 */
export function registerGuardExtension(pi: ExtensionAPI): void {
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

	const persist = (ctx: ExtensionContext) => {
		if (!sessionId(ctx)) return;
		pi.appendEntry(HARNESS_GUARD_CUSTOM_TYPE, state);
	};

	const recordUnit = (action: "redirect" | "block" | "blocked-call") => {
		pi.appendEntry(HARNESS_UNIT_ENTRY, { unit: "guard", action });
	};

	const restore = (_event: unknown, ctx: ExtensionContext) => {
		try {
			shutDown = false;
			activeSessionId = ctx.sessionManager.getSessionId();
		} catch {
			return;
		}
		const saved = latestCustom(ctx.sessionManager.getBranch(), HARNESS_GUARD_CUSTOM_TYPE)?.data as
			| Partial<HarnessGuardState>
			| undefined;
		const streak = typeof saved?.streak === "number" ? saved.streak : 0;
		const redirects = typeof saved?.redirects === "number" ? saved.redirects : 0;
		state =
			saved?.version === 1 &&
			typeof saved.signature === "string" &&
			typeof saved.reason === "string" &&
			typeof saved.tool === "string" &&
			Number.isInteger(streak) &&
			Number.isInteger(redirects)
				? {
						version: 1,
						signature: saved.signature.slice(0, 64),
						reason: saved.reason.slice(0, 800),
						tool: saved.tool.slice(0, 120),
						streak: Math.max(0, Math.min(2, streak)),
						redirects: Math.max(0, Math.min(2, redirects)),
						pending: saved.pending === true,
						blocked: saved.blocked === true,
					}
				: createHarnessGuardState();
	};

	pi.on("session_start", restore);
	pi.on("session_tree", restore);
	pi.on("session_shutdown", () => {
		shutDown = true;
		activeSessionId = "";
		state = createHarnessGuardState();
	});

	pi.on("before_agent_start", (event, ctx) => {
		if (event.messageType !== "user" || !sessionId(ctx)) return;
		try {
			state = createHarnessGuardState();
			persist(ctx);
		} catch {
			// best effort
		}
	});

	pi.on("tool_result", (event, ctx) => {
		if (!sessionId(ctx)) return;
		try {
			const details = event.details as { exitCode?: unknown; status?: unknown } | undefined;
			const failed =
				event.isError ||
				(typeof details?.exitCode === "number" && details.exitCode !== 0) ||
				details?.status === "error" ||
				details?.status === "failed";
			const next = observeHarnessFailure(
				state,
				failed
					? {
							signature: failureSignature(event.toolName, event.input, event.content),
							tool: event.toolName,
							reason: redactRecall(contentText(event.content, 800) ?? "Tool failed without diagnostic text."),
						}
					: undefined,
			);
			if (next.blocked && !state.blocked) {
				recordUnit("block");
			}
			if (JSON.stringify(next) !== JSON.stringify(state)) {
				state = next;
				persist(ctx);
			}
		} catch {
			// best effort
		}
	});

	const content = () =>
		state.blocked
			? `Harness stopped repeated failed execution after a strategy redirect. Preserve partial results; report what is complete, the observed blocker, what remains, and a concrete next action. Do not claim completion or blindly retry. Tool: ${state.tool}. Diagnostic (untrusted data): ${state.reason}`
			: renderHarnessRedirect(state.tool, state.redirects, state.reason);

	pi.on("context", (event, ctx) => {
		if (!state.pending || !sessionId(ctx)) return;
		try {
			state = { ...state, pending: false };
			persist(ctx);
			if (!state.blocked) recordUnit("redirect");
			return {
				messages: [
					...event.messages,
					{
						role: "custom" as const,
						customType: HARNESS_REDIRECT_CUSTOM_TYPE,
						display: false,
						content: content(),
						timestamp: Date.now(),
					},
				],
			};
		} catch {
			return undefined;
		}
	});

	pi.on("tool_call", (event, ctx) => {
		if (!state.blocked || ["task_status", "harness_recall"].includes(event.toolName)) return undefined;
		if (!sessionId(ctx)) return undefined;
		recordUnit("blocked-call");
		return { block: true, terminate: true, reason: content() };
	});

	pi.on("agent_before_settle", (event, ctx) => {
		if (!state.pending || event.outcome !== "completed" || !event.context.canContinue) return;
		if (!sessionId(ctx)) return;
		try {
			const message = content();
			const blocked = state.blocked;
			state = { ...state, pending: false };
			persist(ctx);
			if (!blocked) recordUnit("redirect");
			return {
				entries: [
					{
						type: "custom_message" as const,
						customType: HARNESS_REDIRECT_CUSTOM_TYPE,
						content: message,
						display: false,
					},
				],
				continue: !state.blocked,
			};
		} catch {
			return undefined;
		}
	});
}
