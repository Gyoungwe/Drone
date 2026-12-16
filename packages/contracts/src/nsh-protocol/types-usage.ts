export type UsageCategory = "skills" | "mcp" | "connectors" | "plugins" | "tools" | "ui";

export type UsageStatsRange = "7d" | "30d" | "all";

export interface UsageStatsQuery {
	readonly range?: UsageStatsRange;
	readonly date?: string;
}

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
	readonly sessions: number;
	readonly toolCalls: number;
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

export interface UsageSessionsOverview {
	readonly total: number;
	readonly archived: number;
	readonly turns: number;
	readonly pricedSessions: number;
}

export interface UsageToolsSummary {
	readonly calls: number;
	readonly execDurationMs: number;
	readonly errors: number;
}

export interface UsageTokenBreakdown {
	readonly estimatedBreakdown: true;
	readonly totalTokens: number;
	readonly toolCallsAndResults: number;
	readonly modelThinking: number;
	readonly systemAndTools: number;
	readonly userAndContext: number;
	readonly modelReply: number;
}

export interface UsageTimingBreakdown {
	readonly granular: boolean;
	readonly activeDurationMs: number;
	readonly modelRequests: number;
	readonly modelTotalMs: number;
	readonly toolExecMs: number;
	readonly otherMs: number;
	readonly avgOutputTokPerSec: number;
	readonly firstTokenMs?: number;
	readonly thinkingMs?: number;
	readonly toolArgsMs?: number;
	readonly outputMs?: number;
}

export interface UsageProjectRankItem {
	readonly key: string;
	readonly name: string;
	readonly sessions: number;
	readonly tokens: number;
}

export interface UsageCommandRankItem {
	readonly name: string;
	readonly count: number;
}

export interface UsageRankings {
	readonly projects: readonly UsageProjectRankItem[];
	readonly skills: readonly UsageCounterItem[];
	readonly tools: readonly UsageCounterItem[];
	readonly commands: readonly UsageCommandRankItem[];
}

export interface UsageCleanupInput {
	readonly kind: "skill" | "mcp";
	readonly id: string;
	readonly action: "disable" | "remove";
}
export interface UsageCleanupCandidate extends Pick<UsageCleanupInput, "kind" | "id"> {
	readonly name: string;
	readonly source?: string;
	readonly usageCount: number;
	readonly lastUsedAt: string | null;
	readonly idleDays: number | null;
	readonly enabled: boolean;
	readonly removable: boolean;
}

export interface UsageStatsReport {
	readonly cleanupCandidates?: readonly UsageCleanupCandidate[];
	readonly version: 1;
	readonly updatedAt: string | null;
	readonly range?: UsageStatsRange;
	readonly selectedDate?: string | null;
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
	readonly sessions?: UsageSessionsOverview;
	readonly toolsSummary?: UsageToolsSummary;
	readonly tokenBreakdown?: UsageTokenBreakdown;
	readonly timing?: UsageTimingBreakdown;
	readonly rankings?: UsageRankings;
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

export type UsageStatsPayload = UsageStatsReport;

export interface RecordUsageEventResult {
	readonly ok: true;
	readonly category: UsageCategory;
	readonly key: string;
	readonly count: number;
	readonly lastUsedAt: string;
}
