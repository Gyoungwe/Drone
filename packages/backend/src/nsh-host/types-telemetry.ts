export type RoutingEngine = "laya-local" | "rules" | "model" | "unknown";
export type RoutingMatchVerdict = "hit" | "miss" | "unverified";
export type RoutingManualVerdict = "hit" | "miss";
export type ToolSource = "builtin" | "extension" | "mcp";
export type ConfirmationKind =
	| "ask_user"
	| "permission"
	| "script_approval"
	| "plan_freeze"
	| "proposal_review"
	| "other";

export interface RoutingTurnRecord {
	readonly turnIndex: number;
	readonly timestamp: string;
	readonly engine: RoutingEngine;
	readonly predictedDomains: readonly string[];
	readonly predictedAction?: string;
	readonly confidence?: number | null;
	readonly latencyMs?: number | null;
	readonly fallbackToRules: boolean;
	readonly attemptedEngine?: string;
	readonly selectedEngine?: string;
	readonly reason?: string;
	readonly actualTools: readonly string[];
	readonly actualSkills: readonly string[];
	readonly matchVerdict: RoutingMatchVerdict;
	readonly manualVerdict?: RoutingManualVerdict;
	readonly manualNote?: string;
}

export interface RoutingTelemetryStats {
	readonly totalTurns: number;
	readonly evaluatedTurns: number;
	readonly hits: number;
	readonly misses: number;
	readonly unverified: number;
	readonly accuracy: number | null;
	readonly fallbackCount: number;
	readonly turns: readonly RoutingTurnRecord[];
}

export interface ToolTelemetryItem {
	readonly name: string;
	readonly source: ToolSource;
	readonly calls: number;
	readonly failures: number;
	readonly avgDurationMs: number;
}

export interface ToolTelemetryStats {
	readonly totalCalls: number;
	readonly succeededCalls: number;
	readonly failedCalls: number;
	readonly byTool: readonly ToolTelemetryItem[];
}

export interface SkillTelemetryItem {
	readonly slug: string;
	readonly reads: number;
	readonly firstTurnIndex: number;
	readonly lastReadAt: string;
}

export interface SkillTelemetryStats {
	readonly totalReads: number;
	readonly uniqueCount: number;
	readonly bySkill: readonly SkillTelemetryItem[];
}

export interface MemoryTelemetryStats {
	readonly recallTriggers: number;
	readonly recalledItems: number;
	readonly proposalTriggers: number;
	readonly adoptedCount: number;
	readonly dismissedCount: number;
}

export interface KnowledgeTelemetryStats {
	readonly recallTriggers: number;
	readonly recalledNotes: number;
	readonly wikiProposalTriggers: number;
	readonly adoptedCount: number;
	readonly dismissedCount: number;
}

export interface ConfirmationTelemetryStats {
	readonly totalPrompts: number;
	readonly byKind: Readonly<Record<ConfirmationKind, number>>;
	readonly approvedCount: number;
	readonly rejectedCount: number;
}

export interface SessionUsageTelemetryStats {
	readonly requests: number;
	readonly totalTokens: number;
	readonly inputTokens: number;
	readonly outputTokens: number;
	readonly cacheReadTokens: number;
	readonly cacheHitRate: number | null;
	readonly costUsd: number;
}

export interface SessionAcceptanceTelemetry {
	readonly version: 1;
	readonly sessionId: string;
	readonly title: string;
	readonly createdAt: string;
	readonly updatedAt: string;
	readonly routing: RoutingTelemetryStats;
	readonly tools: ToolTelemetryStats;
	readonly skills: SkillTelemetryStats;
	readonly memory: MemoryTelemetryStats;
	readonly knowledge: KnowledgeTelemetryStats;
	readonly confirmations: ConfirmationTelemetryStats;
	readonly usage: SessionUsageTelemetryStats;
}

export interface SessionTelemetrySummary {
	readonly sessionId: string;
	readonly title: string;
	readonly updatedAt: string;
	readonly routingAccuracy: number | null;
	readonly routingTurns: number;
	readonly totalToolCalls: number;
	readonly skillReads: number;
	readonly memoryRecalls: number;
	readonly knowledgeRecalls: number;
	readonly confirmationsTotal: number;
	readonly cacheHitRate: number | null;
	readonly costUsd: number;
}

export interface TelemetryExportResult {
	readonly format: "json" | "markdown";
	readonly generatedAt: string;
	readonly sessionCount: number;
	readonly content: string;
	readonly sessions: readonly SessionAcceptanceTelemetry[];
}
