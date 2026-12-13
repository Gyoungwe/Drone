export type UsageCategory = "skills" | "mcp" | "connectors" | "plugins" | "tools" | "ui";

export interface UsageCounterItem {
	readonly key: string;
	readonly count: number;
	readonly lastUsedAt: string;
}

export interface UsageDailyPoint {
	readonly date: string;
	readonly total: number;
	readonly skills: number;
	readonly mcp: number;
	readonly connectors: number;
	readonly plugins: number;
	readonly tools: number;
	readonly ui: number;
	readonly tokens: number;
	readonly requests: number;
	readonly costUsd: number;
}

export interface UsageModelItem {
	readonly key: string;
	readonly requests: number;
	readonly totalTokens: number;
	readonly inputTokens: number;
	readonly outputTokens: number;
	readonly cacheReadTokens: number;
	readonly costUsd: number;
	readonly lastUsedAt: string;
}

export interface UsageTokenTotals {
	readonly totalTokens: number;
	readonly inputTokens: number;
	readonly outputTokens: number;
	readonly cacheReadTokens: number;
	readonly requests: number;
	readonly costUsd: number;
}

export interface UsageRecommendation {
	readonly kind: "promote" | "retire_candidate";
	readonly category: UsageCategory;
	readonly key: string;
	readonly count: number;
	readonly reason: string;
}

export interface UsageStatsReport {
	readonly version: 1;
	readonly updatedAt: string | null;
	readonly totals: {
		readonly all: number;
		readonly skills: number;
		readonly mcp: number;
		readonly connectors: number;
		readonly plugins: number;
		readonly tools: number;
		readonly ui: number;
	};
	readonly tokenTotals: UsageTokenTotals;
	readonly heatmap: readonly UsageDailyPoint[];
	readonly skills: readonly UsageCounterItem[];
	readonly mcp: readonly UsageCounterItem[];
	readonly connectors: readonly UsageCounterItem[];
	readonly plugins: readonly UsageCounterItem[];
	readonly tools: readonly UsageCounterItem[];
	readonly ui: readonly UsageCounterItem[];
	readonly models: readonly UsageModelItem[];
	readonly recommendations: readonly UsageRecommendation[];
}

export interface RecordUsageEventResult {
	readonly ok: true;
	readonly category: UsageCategory;
	readonly key: string;
	readonly count: number;
	readonly lastUsedAt: string;
}
