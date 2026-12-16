export type HarnessScope = "global" | "project";

export type HarnessSection = "promptFragments" | "domainAliases" | "deliveryStyle" | "evaporation";

export interface HarnessPromptFragment {
	id: string;
	title: string;
	content: string;
	enabled: boolean;
}

export interface HarnessDeliveryStyle {
	verbosity: "concise" | "balanced" | "detailed";
	language: "auto" | "zh" | "en";
	includeEvidenceSummary: boolean;
	customNote: string;
}

export type HarnessEvaporationKey =
	| "snipThreshold"
	| "pruneThreshold"
	| "summarizeThreshold"
	| "protectedHeadLines"
	| "protectedTailLines"
	| "budgetTokens"
	| "protectedTokens";

export type HarnessEvaporationOverride = Record<HarnessEvaporationKey, number>;

export interface HarnessEffective {
	promptFragments: HarnessPromptFragment[];
	domainAliases: Record<string, string[]>;
	deliveryStyle: HarnessDeliveryStyle;
	evaporation: HarnessEvaporationOverride;
}

export type HarnessOverridePayload = Partial<Pick<HarnessEffective, "promptFragments" | "domainAliases">> & {
	deliveryStyle?: Partial<HarnessDeliveryStyle>;
	evaporation?: Partial<HarnessEvaporationOverride>;
};

export type HarnessSealStatus = "ok" | "missing" | "tampered";

export interface HarnessConfigProvenance {
	source: HarnessScope | "builtin";
	clamped?: boolean;
}

export interface HarnessConfigDiff {
	path: string;
	before: unknown;
	after: unknown;
}

export interface HarnessConfigHistoryEntry {
	id: string;
	scope: HarnessScope;
	timestamp: string;
	summary: string;
}

export interface HarnessConfigSnapshot {
	effectiveHash: string;
	builtin: HarnessEffective;
	globalOverride: HarnessOverridePayload;
	projectOverride: HarnessOverridePayload;
	effective: HarnessEffective;
	provenance: Record<string, HarnessConfigProvenance>;
	diffs: HarnessConfigDiff[];
	projectTrusted: boolean;
	projectCwd: string | null;
	sealStatus: {
		global: HarnessSealStatus;
		project: HarnessSealStatus | "skipped";
	};
	validationWarnings: string[];
	builtinDomainIds: string[];
	evaporationBounds: Record<HarnessEvaporationKey, { min: number; max: number }>;
	history: HarnessConfigHistoryEntry[];
}

export interface HarnessConfigGetParams {
	projectCwd?: string;
}

export interface HarnessConfigSaveParams {
	scope: HarnessScope;
	projectCwd?: string;
	override: HarnessOverridePayload;
	summary?: string;
}

export interface HarnessConfigResetParams {
	scope: HarnessScope | "all";
	section?: HarnessSection | "all";
	projectCwd?: string;
}

export interface HarnessConfigRollbackParams {
	scope: HarnessScope;
	historyId: string;
	projectCwd?: string;
}

export interface HarnessConfigClient {
	get(params?: HarnessConfigGetParams): Promise<HarnessConfigSnapshot>;
	save(params: HarnessConfigSaveParams): Promise<HarnessConfigSnapshot>;
	reset(params: HarnessConfigResetParams): Promise<HarnessConfigSnapshot>;
	rollback(params: HarnessConfigRollbackParams): Promise<HarnessConfigSnapshot>;
}
