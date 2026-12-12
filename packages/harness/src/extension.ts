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

export { EVAP_BATCH_ENTRY, type EvapBatchInfo } from "./evaporation/index.ts";
export { HARNESS_GUARD_CUSTOM_TYPE } from "./guards/index.ts";
export { HARNESS_CHECKPOINT_ENTRY, HARNESS_CONTRACT_ENTRY, HARNESS_UNIT_ENTRY } from "./prompt/index.ts";
export { SKILL_POLICY_CHANNEL } from "./router/skill-policy.ts";
export { TURN_META_ENTRY } from "./turn-context/index.ts";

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

export {
	DECISION_CORPUS_CHANNEL,
	RECALL_OUTCOME_CHANNEL,
	type RecallCandidateItem,
	type RecallCandidatesRequest,
	type RecallOutcomeEvent,
	VAULT_CANDIDATES_CHANNEL,
} from "./router/recall-hooks.ts";
