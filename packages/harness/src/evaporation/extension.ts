import { type ExtensionAPI, type ExtensionContext, getAgentDir } from "@earendil-works/pi-coding-agent";
import { readContextManagerMode, readEvapConfig } from "./config.ts";
import { evaporateWire } from "./evaporate.ts";
import { createEvapState, type EvapConfig, type EvapState, type EvapWireMessage } from "./types.ts";

export const EVAP_BATCH_ENTRY = "drone-evap-batch" as const;
export const CONTEXT_EVICTED_EVENT = "pi-core:host.context-evicted" as const;
export const LEGACY_CONTEXT_EVICTED_EVENT = "drone:context-evicted" as const;

export interface EvapExtensionOptions {
	agentDir?: string;
	isEnabled?: () => boolean;
	getConfig?: () => EvapConfig;
}

/**
 * Registers the context evaporation `context` hook.
 * - Reports each active evaporation batch via `pi.appendEntry("drone-evap-batch", batch)`.
 * - Emits `pi-core:host.context-evicted` (`{ v: 1, sessionId, toolCallIds }`) so `pi-core`
 *   evidence restore knows which tool outputs were evicted.
 */
export function registerEvapExtension(pi: ExtensionAPI, options: EvapExtensionOptions = {}): void {
	const resolveAgentDir = () => options.agentDir ?? getAgentDir();
	const enabled = options.isEnabled ?? (() => readContextManagerMode(resolveAgentDir()) === "evaporation");
	const getConfig = options.getConfig ?? (() => readEvapConfig(resolveAgentDir()));

	let currentSessionId = "";
	let active = false;
	let state: EvapState = createEvapState();

	const liveEnabled = (): boolean => active && enabled();

	let lockTail: Promise<unknown> = Promise.resolve();
	function withLock<T>(fn: () => Promise<T>): Promise<T> {
		const run = lockTail.then(fn, fn);
		lockTail = run.then(
			() => {},
			() => {},
		);
		return run;
	}

	function windowTokensFor(ctx: ExtensionContext | undefined, config: EvapConfig): number {
		const modelWindow = ctx?.model?.contextWindow ?? 0;
		return Math.min(modelWindow, config.budgetTokens) || config.budgetTokens;
	}

	pi.on("session_start", async (_event, ctx) => {
		try {
			if (!enabled()) {
				active = false;
				currentSessionId = "";
				return;
			}
			active = true;
			state = createEvapState();
			currentSessionId = ctx.sessionManager.getSessionId();
		} catch {
			active = false;
			currentSessionId = "";
		}
	});

	pi.on("session_shutdown", () => {
		active = false;
		currentSessionId = "";
		state = createEvapState();
	});

	pi.on("session_compact", async () => {
		if (!active) return;
		state = createEvapState();
	});

	pi.on("context", async (event, ctx) => {
		if (!liveEnabled()) return undefined;
		const sessionId = currentSessionId;
		let config: EvapConfig;
		let windowTokens: number;
		try {
			config = getConfig();
			if (ctx.sessionManager.getSessionId() !== sessionId) return undefined;
			windowTokens = windowTokensFor(ctx, config);
		} catch {
			return undefined;
		}
		let usageTokens: number | null = null;
		try {
			usageTokens = ctx.getContextUsage()?.tokens ?? null;
		} catch {
			usageTokens = null;
		}
		return withLock(async () => {
			if (!active || !sessionId || sessionId !== currentSessionId) return undefined;
			const wire = event.messages as unknown as EvapWireMessage[];
			const result = evaporateWire(wire, state, config, {
				windowTokens,
				usageTokens,
			});
			if (result.batch.snipped + result.batch.pruned > 0) {
				pi.appendEntry(EVAP_BATCH_ENTRY, result.batch);
				const evicted = result.messages
					.filter(
						(message, index) =>
							message.role === "toolResult" && JSON.stringify(message) !== JSON.stringify(wire[index]),
					)
					.map((message) => (message as unknown as { toolCallId?: string }).toolCallId)
					.filter((id): id is string => typeof id === "string" && id.length > 0);
				if (evicted.length) {
					const toolCallIds = evicted.slice(0, 64);
					pi.events.emit(CONTEXT_EVICTED_EVENT, { v: 1, sessionId, toolCallIds });
					pi.events.emit(LEGACY_CONTEXT_EVICTED_EVENT, { sessionId, toolCallIds });
				}
			}
			if (result.messages === wire) return undefined;
			return { messages: result.messages as unknown as typeof event.messages };
		}).catch(() => undefined);
	});
}
