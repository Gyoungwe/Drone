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
	readonly heatmap: readonly UsageDailyPoint[];
	readonly skills: readonly UsageCounterItem[];
	readonly mcp: readonly UsageCounterItem[];
	readonly connectors: readonly UsageCounterItem[];
	readonly plugins: readonly UsageCounterItem[];
	readonly tools: readonly UsageCounterItem[];
	readonly ui: readonly UsageCounterItem[];
	readonly recommendations: readonly UsageRecommendation[];
}

export interface RecordUsageEventResult {
	readonly ok: true;
	readonly category: UsageCategory;
	readonly key: string;
	readonly count: number;
	readonly lastUsedAt: string;
}
