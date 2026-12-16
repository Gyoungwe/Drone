import { type ExtensionAPI, getAgentDir } from "@earendil-works/pi-coding-agent";
import { EVAP_BATCH_ENTRY } from "@gyoungwe/drone-contracts";
import { getBudgetCoordinator, sampleContextBudget } from "../context-budget/sampler.ts";
import { getTurnHarnessOverride } from "../custom-override/runtime.ts";
import { readContextManagerMode, readEvapConfig } from "./config.ts";
import { evaporateWire } from "./evaporate.ts";
import { createEvapState, type EvapConfig, type EvapState, type EvapWireMessage } from "./types.ts";

export { EVAP_BATCH_ENTRY } from "@gyoungwe/drone-contracts";
export const CONTEXT_EVICTED_EVENT = "pi-core:host.context-evicted" as const;
export const RESEARCH_CONTEXT_EVICTED_EVENT = "pi-research:host.context-evicted" as const;
export const KNOWLEDGE_CONTEXT_EVICTED_EVENT = "pi-knowledge:host.context-evicted" as const;

export interface EvapExtensionOptions {
	agentDir?: string;
	isEnabled?: () => boolean;
	getConfig?: (cwd?: string) => EvapConfig;
}

/**
 * Registers the context evaporation `context` hook.
 * - Reports each active evaporation batch via `pi.appendEntry("drone-evap-batch", batch)`.
 * - Emits `pi-core:host.context-evicted` (`{ v: 1, sessionId, toolCallIds }`) so `pi-core`
 *   evidence restore knows which tool outputs were evicted.
 */
function emitEvapOutcomes(
	pi: ExtensionAPI,
	sessionId: string,
	wire: EvapWireMessage[],
	result: ReturnType<typeof evaporateWire>,
): void {
	if (result.batch.snipped + result.batch.pruned <= 0) return;
	getBudgetCoordinator(pi).recordEvapBatch(sessionId, result.batch.savedEstTokens, result.batch.tier);
	pi.appendEntry(EVAP_BATCH_ENTRY, result.batch);
	const evicted = result.messages
		.filter(
			(message, index) =>
				message.role === "toolResult" && JSON.stringify(message) !== JSON.stringify(wire[index]),
		)
		.map((message) => (message as unknown as { toolCallId?: string }).toolCallId)
		.filter((id): id is string => typeof id === "string" && id.length > 0);
	if (evicted.length === 0) return;
	const toolCallIds = evicted.slice(0, 64);
	pi.events.emit(CONTEXT_EVICTED_EVENT, { v: 1, sessionId, toolCallIds });
	pi.events.emit(RESEARCH_CONTEXT_EVICTED_EVENT, { v: 1, sessionId, toolCallIds });
	pi.events.emit(KNOWLEDGE_CONTEXT_EVICTED_EVENT, { v: 1, sessionId, toolCallIds });
}

export function registerEvapExtension(pi: ExtensionAPI, options: EvapExtensionOptions = {}): void {
	const resolveAgentDir = () => options.agentDir ?? getAgentDir();
	const enabled = options.isEnabled ?? (() => readContextManagerMode(resolveAgentDir()) === "evaporation");
	const getConfig =
		options.getConfig ??
		((cwd?: string) => readEvapConfig(resolveAgentDir(), cwd, getTurnHarnessOverride(pi).snapshot));

	let currentSessionId = "";
	let active = false;
	let state: EvapState = createEvapState();
	let lockTail: Promise<unknown> = Promise.resolve();
	const withLock = <T>(fn: () => Promise<T>): Promise<T> => {
		const run = lockTail.then(fn, fn);
		lockTail = run.then(
			() => undefined,
			() => undefined,
		);
		return run;
	};

	pi.on("session_start", async (_event, ctx) => {
		try {
			active = enabled();
			state = createEvapState();
			currentSessionId = active ? ctx.sessionManager.getSessionId() : "";
			if (active && currentSessionId) {
				getBudgetCoordinator(pi).setEvapSession(currentSessionId, {
					mode: "evaporation",
					config: getConfig(ctx.cwd),
				});
			}
		} catch {
			active = false;
			currentSessionId = "";
		}
	});
	pi.on("session_shutdown", () => {
		if (currentSessionId) getBudgetCoordinator(pi).clear(currentSessionId);
		active = false;
		currentSessionId = "";
		state = createEvapState();
	});
	pi.on("session_compact", async () => {
		if (active) state = createEvapState();
	});
	pi.on("context", async (event, ctx) => {
		if (!active || !enabled()) {
			if (currentSessionId) getBudgetCoordinator(pi).clear(currentSessionId);
			return undefined;
		}
		const sessionId = currentSessionId;
		let config: EvapConfig;
		try {
			config = getConfig(ctx.cwd);
			if (ctx.sessionManager.getSessionId() !== sessionId) return undefined;
		} catch {
			return undefined;
		}
		getBudgetCoordinator(pi).setEvapSession(sessionId, { mode: "evaporation", config });
		const snapshot = sampleContextBudget(ctx, {
			mode: "evaporation",
			evapBudgetTokens: config.budgetTokens,
		});
		const windowTokens = snapshot.effectiveWindowTokens || config.budgetTokens;
		const usageTokens = snapshot.usageTokens;
		return withLock(async () => {
			if (!active || !sessionId || sessionId !== currentSessionId) return undefined;
			const wire = event.messages as unknown as EvapWireMessage[];
			const result = evaporateWire(wire, state, config, { windowTokens, usageTokens });
			emitEvapOutcomes(pi, sessionId, wire, result);
			return result.messages === wire
				? undefined
				: { messages: result.messages as unknown as typeof event.messages };
		}).catch(() => undefined);
	});
}
