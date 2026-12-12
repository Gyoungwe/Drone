/**
 * 上下文蒸发（Context Evaporation）核心类型。
 * 纯类型与默认值，零 SDK 依赖。
 */

export type { ContextManagerMode } from "../session-ui-state";

export interface EvapTiers {
	snip: number;
	prune: number;
	summarize: number;
}

export interface EvapConfig {
	tiers: EvapTiers;
	budgetTokens: number;
	protectionTokens: number;
	headLines: number;
	tailLines: number;
	headTailThreshold: number;
	tier2Scope: "all" | "gt4k";
	trimAssistantText: boolean;
	protectedTools: string[];
}

export const DEFAULT_EVAP_CONFIG: EvapConfig = {
	tiers: { snip: 60, prune: 85, summarize: 95 },
	budgetTokens: 262144,
	protectionTokens: 8000,
	headLines: 15,
	tailLines: 25,
	headTailThreshold: 4096,
	tier2Scope: "all",
	trimAssistantText: false,
	protectedTools: ["todo"],
};
