import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { ExtensionContext, InlineExtension, ToolCallEvent } from "@earendil-works/pi-coding-agent";
import { evaluatedText } from "./evaluate.ts";
import { PERMISSION_STATE_CHANNEL, type PermissionEventBus, type PermissionStateRequest } from "./mode.ts";

const finalChecks = new WeakSet<InlineExtension>();
const HOST_GATE_SECRET_KEY = Symbol.for("@gyoungwe/drone-harness/host-permission-secret@1");

function hostGateSecret(): Buffer {
	const holder = globalThis as Record<PropertyKey, unknown>;
	const existing = holder[HOST_GATE_SECRET_KEY];
	if (Buffer.isBuffer(existing)) return existing;
	const secret = randomBytes(32);
	Object.defineProperty(holder, HOST_GATE_SECRET_KEY, {
		value: secret,
		writable: false,
		configurable: false,
		enumerable: false,
	});
	return secret;
}

export function signHostGateChallenge(challenge: string, sessionId?: string): string {
	return createHmac("sha256", hostGateSecret())
		.update(`${sessionId ?? ""}\0${challenge}`)
		.digest("hex");
}

export function verifyHostGateProof(
	challenge: string,
	sessionId: string | undefined,
	proof: unknown,
): boolean {
	if (typeof proof !== "string" || proof.length === 0) return false;
	const expected = Buffer.from(signHostGateChallenge(challenge, sessionId), "utf8");
	const actual = Buffer.from(proof, "utf8");
	return expected.length === actual.length && timingSafeEqual(expected, actual);
}

export function attachHostPermissionStateResponder(
	events: PermissionEventBus | undefined,
	getBoundSessionId: () => string | undefined,
	bindSessionId: (id: string) => void,
): () => void {
	if (!events) return () => undefined;
	return events.on(PERMISSION_STATE_CHANNEL, (raw) => {
		const req = raw as Partial<PermissionStateRequest> | null;
		if (req?.v !== 1 || typeof req.answer !== "function" || typeof req.challenge !== "string") return;
		if (req.challenge.length < 16) return;
		const boundSessionId = getBoundSessionId();
		if (boundSessionId !== undefined) {
			if (req.sessionId !== boundSessionId) return;
		} else if (typeof req.sessionId === "string" && req.sessionId.length > 0) {
			bindSessionId(req.sessionId);
		}
		req.answer({
			managedByHost: true,
			hostProof: signHostGateChallenge(req.challenge, req.sessionId),
		});
	});
}

/**
 * 把复核扩展移到列表末尾（其余顺序不变）。SDK 先加载路径扩展，再按此顺序加载内联扩展，
 * 所以列表末尾即整条 tool_call 链的末尾。
 */
export function placeFinalPermissionCheckLast(factories: InlineExtension[]): InlineExtension[] {
	return [
		...factories.filter((factory) => !finalChecks.has(factory)),
		...factories.filter((factory) => finalChecks.has(factory)),
	];
}

export function createFinalCheckExtension(
	approvals: Map<string, { input: Record<string, unknown>; evaluated: string }>,
	getEvaluate: () =>
		| ((
				event: ToolCallEvent,
				ctx: ExtensionContext,
		  ) => Promise<{ block: boolean; reason: string } | undefined>)
		| undefined,
): InlineExtension {
	const finalCheck: InlineExtension = {
		name: "permission-final-check",
		factory: (pi) => {
			pi.on("tool_call", async (event, ctx) => {
				const approval = approvals.get(event.toolCallId);
				approvals.delete(event.toolCallId);
				const evaluate = getEvaluate();
				if (!approval || !evaluate) {
					return { block: true, reason: `Permission gate did not evaluate this ${event.toolName} call.` };
				}
				const currentInput = (event.input ?? {}) as Record<string, unknown>;
				if (evaluatedText(event.toolName, currentInput) !== approval.evaluated) {
					return evaluate({ ...event, input: currentInput }, ctx);
				}
				if (evaluatedText(event.toolName, approval.input) !== approval.evaluated) {
					return evaluate({ ...event, input: approval.input }, ctx);
				}
				return;
			});
		},
	};
	finalChecks.add(finalCheck);
	return finalCheck;
}
