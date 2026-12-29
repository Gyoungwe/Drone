import { createHash } from "node:crypto";
import { join, resolve } from "node:path";

export * from "./channel/agent-work.ts";
export * from "./channel/topic.ts";
export * from "./guards/control-chars.ts";
export * from "./guards/harness-text-guard.ts";
export * from "./guards/skill-scanner.ts";
export * from "./json-utils.ts";
export * from "./permissions/taint-tier.ts";
export * from "./router/domains.ts";
export * from "./router/memory-sanitize.ts";
export * from "./router/recall-filter.ts";
export * from "./router/turn-gate-policy.ts";
export * from "./scrub-secrets.ts";
export * from "./sealed-json-store.ts";
export * from "./usage-stats.ts";
export const SKILL_POLICY_CHANNEL = "drone:harness/skill-policy/v1";
export const HARNESS_GUARD_CUSTOM_TYPE = "drone-harness-guard-v1" as const;
export const TURN_META_ENTRY = "drone-turn-meta" as const;
export const HARNESS_CONTRACT_ENTRY = "drone-harness-contract" as const;
export const HARNESS_CHECKPOINT_ENTRY = "drone-harness-checkpoint" as const;
export const HARNESS_UNIT_ENTRY = "drone-harness-unit" as const;
export const IMAGE_FULL_TOKENS = 1000;
export const EVAP_BATCH_ENTRY = "drone-evap-batch" as const;
export interface EvapBatchInfo {
	tier: number;
	usagePct: number;
	wireEstTokens: number;
	snipped: number;
	pruned: number;
	savedEstTokens: number;
	cacheHits: number;
	mapSize: number;
}
export function indexFile(indexDir: string): string {
	return join(indexDir, "index.json");
}

/** Isolated per-project capability index dir so project skills never leak across projects. */
export function projectIndexDir(indexDir: string, cwd: string): string {
	const hash = createHash("sha256").update(resolve(cwd)).digest("hex").slice(0, 16);
	return join(indexDir, "projects", hash);
}

export const BRIEFS = "pi-harness:briefs/v1";
export const SUMMARIZE = "pi-harness:summarize/v1";
export const HARNESS_CONFIG = "pi-harness:harness-config/v1";
export const RSI_GATE = "pi-harness:rsi-gate/v1";
export type ServiceRequest<T> = { data: T; reply: (result: Promise<unknown>) => void };
export function singleReply<T>(topic: string, replies: readonly Promise<unknown>[]): Promise<T> {
	if (replies.length !== 1) throw new Error(`${topic}: expected one responder`);
	return replies[0] as Promise<T>;
}
export type { SessionActivityKind, SessionLiveActivity } from "./nsh-protocol/shared-types.ts";
export * from "./nsh-protocol/types-harness-config.ts";
export * from "./nsh-protocol/types-mcp-apps.ts";
export * from "./nsh-protocol/types-rsi-audit.ts";
export * from "./nsh-protocol/types-ui-overrides.ts";
export * from "./nsh-protocol/types-ui-spec.ts";
export * from "./research-sources.ts";
export * from "./settings.ts";
export type RsiGateQuery = {
	readonly op: "evaluateHarnessPatch";
	readonly baseGlobalOverride: import("./nsh-protocol/types-harness-config.ts").HarnessOverridePayload;
	readonly baseProjectOverride?: import("./nsh-protocol/types-harness-config.ts").HarnessOverridePayload;
	readonly scope: import("./nsh-protocol/types-harness-config.ts").HarnessScope;
	readonly patch: import("./nsh-protocol/types-harness-config.ts").HarnessOverridePayload;
	readonly layer2Cases?: readonly import("./nsh-protocol/types-rsi-audit.ts").RsiCalibrationSample[];
	readonly newFailureCases?: readonly import("./nsh-protocol/types-rsi-audit.ts").RsiCalibrationSample[];
	readonly requiresLayaEval?: boolean;
	readonly layaOnline?: boolean;
};
export type BriefQuery<T> = { agentDir: string } & (
	| { op: "get" | "generate"; items: readonly T[] }
	| { op: "set"; key: string; zh: string }
);
export type HarnessConfigQuery = { agentDir: string; projectCwd?: string } & (
	| { op: "get" }
	| {
			op: "save";
			scope: import("./nsh-protocol/types-harness-config.ts").HarnessScope;
			override: import("./nsh-protocol/types-harness-config.ts").HarnessOverridePayload;
			summary?: string;
	  }
	| {
			op: "reset";
			scope: import("./nsh-protocol/types-harness-config.ts").HarnessScope | "all";
			section?: import("./nsh-protocol/types-harness-config.ts").HarnessSection | "all";
	  }
	| {
			op: "rollback";
			scope: import("./nsh-protocol/types-harness-config.ts").HarnessScope;
			historyId: string;
	  }
);
