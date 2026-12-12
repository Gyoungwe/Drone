import type { ExtensionContext, InlineExtension, ToolCallEvent } from "@earendil-works/pi-coding-agent";

import { evaluatedText, HOST_GATE_SECRET_KEY } from "@gyoungwe/drone-contracts/permissions";

const finalChecks = new WeakSet<InlineExtension>();
// Pi shares one context across the handlers of a single session_start. The
// independently loaded harness can check identity, but cannot add contexts.
const hostedStarts = new WeakSet<ExtensionContext>();
// Reserve the existing slot before any session listeners run. A conflicting
// non-configurable value must fail startup rather than act as a verifier.
Object.defineProperty(globalThis, Symbol.for(HOST_GATE_SECRET_KEY), {
	value: hostedStarts.has.bind(hostedStarts),
	writable: false,
	configurable: false,
	enumerable: false,
});

export function registerHostedStart(ctx: ExtensionContext) {
	hostedStarts.add(ctx);
	return () => hostedStarts.delete(ctx);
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
