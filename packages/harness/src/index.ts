import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerCandidateAdopt, registerHarnessAgentsDir } from "./bots/index.ts";
import { registerChannelExtension } from "./channel/index.ts";
import { registerCloudflareAsk } from "./cloudflare/index.ts";
import { registerCompactionGuard } from "./compaction/index.ts";
import { registerDeliverFiles } from "./deliver-files/index.ts";
import { registerEvapExtension } from "./evaporation/index.ts";
import {
	registerBiosafetyRefusalDetector,
	registerCostCircuitBreaker,
	registerGuardExtension,
	registerSkillMcpScanner,
} from "./guards/index.ts";
import { registerPermissions } from "./permissions/extension.ts";
import { registerPromptExtension } from "./prompt/index.ts";
import { registerRecallTool } from "./recall/index.ts";
import { registerRouter } from "./router/extension.ts";
import { registerTurnContext } from "./turn-context/index.ts";
import { resolvePackageHarnessUnits } from "./units.ts";

export {
	AGENTS_DIRS_EVENT,
	CANDIDATE_ADOPT_EVENT,
	HARNESS_AGENTS_DIR,
	PROTECTED_BOT_IDS,
	registerCandidateAdopt,
	registerHarnessAgentsDir,
} from "./bots/index.ts";
export { registerChannelExtension } from "./channel/index.ts";
export { registerCloudflareAsk } from "./cloudflare/index.ts";
export {
	type BoundCompactionOptions,
	type BoundCompactionResult,
	type BoundCompactionStats,
	type BoundedCompactRunner,
	boundCompactionMessages,
	boundCompactionText,
	buildBoundedCompactionInstructions,
	COMPACTION_GUARD_ENTRY,
	type CompactionBudget,
	type CompactionBudgetOptions,
	type CompactionGuardEntryData,
	type CompactionGuardOptions,
	type CompactionGuardState,
	type CompactionMessage,
	type CompactionPreparation,
	type CompactionSkipReason,
	computePercentageCompactionBudget,
	createCompactionGuardState,
	DEFAULT_MAX_ITEM_CHARS,
	DEFAULT_MAX_RESERVE_TOKENS,
	DEFAULT_MAX_TOTAL_CHARS,
	DEFAULT_MIN_MESSAGES,
	DEFAULT_MIN_REDUCTION_RATIO,
	DEFAULT_MIN_REDUCTION_TOKENS,
	DEFAULT_MIN_RESERVE_TOKENS,
	DEFAULT_MIN_SUMMARY_TOKENS,
	DEFAULT_RESERVE_RATIO,
	DEFAULT_TRIGGER_RATIO,
	estimatePreparationInputTokens,
	isEffectiveCompaction,
	MAX_BACKOFF_TURNS,
	nextBackoffTurns,
	registerCompactionGuard,
} from "./compaction/index.ts";
export {
	DELIVER_TOOL,
	DELIVERY_CHECK_CHANNEL,
	type DeliveryCheckRequest,
	type DeliveryCheckResponse,
	makeDeliverFilesTool,
	registerDeliverFiles,
} from "./deliver-files/index.ts";
export {
	CONTEXT_EVICTED_EVENT,
	EVAP_BATCH_ENTRY,
	type EvapBatchInfo,
	KNOWLEDGE_CONTEXT_EVICTED_EVENT,
	RESEARCH_CONTEXT_EVICTED_EVENT,
	registerEvapExtension,
} from "./evaporation/index.ts";
export {
	BIOSAFETY_REFUSAL_ENTRY,
	type BiosafetyRefusalDetectorOptions,
	type BiosafetyRefusalDiagnosis,
	type BiosafetyRefusalInput,
	type BiosafetyRefusalReason,
	buildBiosafetyRefusalNotice,
	COST_GUARD_ENTRY,
	type CostBudgetConfig,
	type CostCircuitBreakerOptions,
	type CostGuardState,
	computeBranchCostUsd,
	createCostGuardState,
	DEFAULT_FALLBACK_MODELS,
	DEFAULT_MAX_USD,
	DEFAULT_STEP_USD,
	DEFAULT_WARN_USD,
	detectFalseBiosafetyRefusal,
	extractCostFromMessage,
	extractCostFromToolResult,
	extractCostFromUsage,
	HARNESS_GUARD_CUSTOM_TYPE,
	HARNESS_REDIRECT_CUSTOM_TYPE,
	isExternalSkill,
	type McpToolScanInput,
	registerBiosafetyRefusalDetector,
	registerCostCircuitBreaker,
	registerGuardExtension,
	registerSkillMcpScanner,
	resolveCostBudgetConfig,
	type SecurityScanFinding,
	type SecurityScanResult,
	type SecurityScanSeverity,
	SKILL_MCP_SCAN_ENTRY,
	type SkillMcpScannerOptions,
	scanMcpToolDefinitions,
	scanSkillMarkdown,
} from "./guards/index.ts";
export {
	DEFAULT_JEV_MODEL,
	DEFAULT_JEV_THRESHOLD,
	type HostModelSettings,
	MODEL_SETTINGS_CHANNEL,
	type ModelSettingsRequest,
} from "./models/settings.ts";
export * from "./permissions/index.ts";
export {
	ANSWER_MODE_CUSTOM_TYPE,
	HARNESS_CHECKPOINT_CUSTOM_TYPE,
	HARNESS_CHECKPOINT_ENTRY,
	HARNESS_CONTRACT_ENTRY,
	HARNESS_PROMPT_SECTION,
	HARNESS_UNIT_ENTRY,
	registerPromptExtension,
} from "./prompt/index.ts";
export {
	type BranchToolOutput,
	collectBranchToolOutputs,
	MAX_REREAD_CHARS,
	makeHarnessRecallTool,
	makeReadToolOutputTool,
	READ_TOOL_OUTPUT_NOTICE,
	READ_TOOL_OUTPUT_TOOL,
	type ReadToolOutputCatalogResult,
	type ReadToolOutputParams,
	type ReadToolOutputResult,
	type ReadToolOutputSliceResult,
	redactRecall,
	registerRecallTool,
	rereadToolOutputFromBranch,
	type ToolOutputCatalogItem,
} from "./recall/index.ts";
export {
	DEFAULT_POLL_INTERVAL_MS,
	RESIDENT_SKILLS,
	RETRIEVAL_ENTRY_CANDIDATES,
	type RouterOptions,
} from "./router/config.ts";
export { domainById } from "./router/domains.ts";
export { EXPANDED_ENTRY, type ExpandedRecord } from "./router/expand.ts";
export { HINT_MESSAGE, HINT_THRESHOLD, registerRouter } from "./router/extension.ts";
export {
	buildProjectTags,
	DECISION_CORPUS_CHANNEL,
	type DecisionCorpusEvent,
	MEMORY_PROPOSAL_CHANNEL,
	MEMORY_PROPOSAL_ENTRY,
	type MemoryProposalEvent,
	RECALL_CANDIDATES_CHANNEL,
	RECALL_INJECT_MAX_CHARS,
	RECALL_MESSAGE_TYPE,
	RECALL_OUTCOME_CHANNEL,
	type RecallCandidateItem,
	type RecallCandidatesRequest,
	type RecallErrorKind,
	type RecallMemoryStats,
	type RecallOutcomeEvent,
	runPostTurnRecallAndMemoryGate,
	runPreTurnRecall,
	type TurnRecallTrace,
} from "./router/recall-hooks.ts";
export { CONTRIBUTE_CHANNEL, type ContributeRequest, LOAD_TOOL } from "./router/router.ts";
export { excludedSkillNames, SKILL_POLICY_CHANNEL, type SkillPolicyRequest } from "./router/skill-policy.ts";
export { indexFile, projectIndexDir } from "./router/store.ts";
export {
	REDACTED,
	redactSecrets,
	type SecretKind,
	scrubText,
	type TokenKind,
} from "./scrub-secrets.ts";
export {
	registerTurnContext,
	TURN_CONTEXT_CUSTOM_TYPE,
	TURN_META_ENTRY,
} from "./turn-context/index.ts";
export {
	HARNESS_PACKAGE_UNITS,
	type HarnessPackageUnit,
	type HarnessPackageUnitState,
	resolvePackageHarnessUnits,
} from "./units.ts";

/** Pi package entry: `pi install <path-to-packages/harness>` loads this with default options. */
export default function droneHarness(pi: ExtensionAPI): void {
	const { units } = resolvePackageHarnessUnits();
	if (units.router) registerRouter(pi);
	if (units.context) {
		registerPromptExtension(pi, { familyPrompt: units.familyPrompt });
		registerTurnContext(pi);
		registerCompactionGuard(pi);
	}
	if (units.guard) {
		registerGuardExtension(pi);
		registerCostCircuitBreaker(pi);
		registerBiosafetyRefusalDetector(pi);
		registerSkillMcpScanner(pi);
	}
	if (units.deliverFiles) registerDeliverFiles(pi);
	if (units.recall) registerRecallTool(pi);
	if (units.cloudflare) registerCloudflareAsk(pi);
	if (units.channel) registerChannelExtension(pi);
	if (units.evap) registerEvapExtension(pi);
	registerHarnessAgentsDir(pi);
	registerCandidateAdopt(pi);
	// Security invariant: permissions guard is always registered and never disabled via DRONE_HARNESS_DISABLE.
	registerPermissions(pi);
}
