import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { extractMcpToolNamespace } from "./tool-search-namespace";

export const DRONE_MCP_IDLE_EVICT_TURNS = 10;

export interface ModelEvictionIdentity {
	readonly api?: string;
	readonly provider?: string;
}

export interface EvictUnusedOptions {
	readonly boundary?: "turn" | "compact";
	readonly model?: ModelEvictionIdentity;
}

/**
 * Provider APIs in `@earendil-works/pi-ai` that invoke `collapseSystemMessages(context)`,
 * folding any mid-session `tools[]` removal/redeclaration back to byte 0 and busting the prefix cache.
 */
const COLLAPSE_SYSTEM_MESSAGE_APIS: ReadonlySet<string> = new Set([
	"google-interactions",
	"google-generative-ai",
	"google-vertex",
	"bedrock-converse-stream",
]);

/** Providers routed through `collapseSystemMessages` transports. */
const COLLAPSE_SYSTEM_MESSAGE_PROVIDERS: ReadonlySet<string> = new Set([
	"google-ai-ultra",
	"google",
	"google-vertex",
	"google-gemini-cli",
	"google-antigravity",
	"amazon-bedrock",
]);

export const isPositiveInt = (value: unknown): value is number =>
	typeof value === "number" && Number.isInteger(value) && value > 0;

/**
 * True when the active model's transport collapses mid-conversation tool/system deltas to byte 0
 * (`google-interactions`, `google-generative-ai`, `google-vertex`, `bedrock-converse-stream`, or
 * `google-ai-ultra` / `google` providers). Mid-session idle tool eviction is disabled for these
 * models and deferred strictly to `session_compact` boundaries.
 */
export function isCollapseSystemMessagesModel(model: ModelEvictionIdentity | undefined): boolean {
	if (!model) return false;
	const api = typeof model.api === "string" ? model.api.trim().toLowerCase() : "";
	if (api && COLLAPSE_SYSTEM_MESSAGE_APIS.has(api)) return true;
	const provider = typeof model.provider === "string" ? model.provider.trim().toLowerCase() : "";
	return Boolean(provider && COLLAPSE_SYSTEM_MESSAGE_PROVIDERS.has(provider));
}

const isExternalMcpTool = (name: string): boolean => extractMcpToolNamespace(name) !== undefined;

export type McpEvictionTracker = ReturnType<typeof createMcpEvictionTracker>;

export function createMcpEvictionTracker(rawIdleTurns: number = DRONE_MCP_IDLE_EVICT_TURNS) {
	const idleEvictTurns = isPositiveInt(rawIdleTurns) ? rawIdleTurns : DRONE_MCP_IDLE_EVICT_TURNS;
	const activated = new Set<string>();
	const activatedTurn = new Map<string, number>();
	const lastUsedTurn = new Map<string, number>();
	let currentTurn = 0;

	return {
		recordActivated(names: readonly string[], alreadyActive: ReadonlySet<string>) {
			for (const name of names) {
				if (isExternalMcpTool(name) && !alreadyActive.has(name)) {
					activated.add(name);
					if (!activatedTurn.has(name)) activatedTurn.set(name, currentTurn);
				}
			}
		},
		recordUsed(toolName: string) {
			if (activated.has(toolName)) lastUsedTurn.set(toolName, currentTurn);
		},
		nextTurn() {
			currentTurn += 1;
		},
		evictUnused(
			pi: Pick<ExtensionAPI, "getActiveTools" | "setActiveTools">,
			options?: EvictUnusedOptions,
		): string[] {
			if (!activated.size) return [];
			const boundary = options?.boundary ?? "compact";
			if (boundary === "turn" && isCollapseSystemMessagesModel(options?.model)) return [];
			const toEvict = new Set(
				[...activated].filter((name) => {
					const usedAt = lastUsedTurn.get(name);
					if (boundary === "turn") {
						const anchor = usedAt ?? activatedTurn.get(name) ?? 0;
						return currentTurn - anchor >= idleEvictTurns;
					}
					return usedAt === undefined || currentTurn - usedAt >= idleEvictTurns;
				}),
			);
			if (!toEvict.size) return [];
			const current = pi.getActiveTools();
			const next = current.filter((name) => !toEvict.has(name));
			for (const name of toEvict) {
				activated.delete(name);
				activatedTurn.delete(name);
				lastUsedTurn.delete(name);
			}
			if (next.length !== current.length) pi.setActiveTools(next);
			return [...toEvict];
		},
		reset: () => {
			activated.clear();
			activatedTurn.clear();
			lastUsedTurn.clear();
			currentTurn = 0;
		},
	};
}
