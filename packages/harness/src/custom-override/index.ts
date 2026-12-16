import { type ExtensionAPI, getAgentDir } from "@earendil-works/pi-coding-agent";
import { refreshTurnHarnessOverride } from "./runtime.ts";
import { type HarnessToolsOptions, registerHarnessCustomTools } from "./tools.ts";

export { enforceInvariants, formatUnifiedOverrideDiff, mergeOverridePatch } from "./merge.ts";
export {
	applyCustomEvapOverride,
	getTurnHarnessOverride,
	matchCustomDomainAliases,
	refreshTurnHarnessOverride,
	renderCustomPromptAppendix,
	type TurnHarnessOverrideState,
} from "./runtime.ts";
export {
	BUILTIN_HARNESS_EFFECTIVE,
	canonicalDigest,
	EVAPORATION_BOUNDS,
	HarnessOverrideSchema,
	scanHarnessText,
	validateOverridePayload,
} from "./schema.ts";
export { configStore, type HarnessConfigStore } from "./store.ts";
export {
	createHarnessToolsSessionState,
	HARNESS_APPLY_OVERRIDE_TOOL,
	HARNESS_INSPECT_TOOL,
	HARNESS_PROPOSE_EDIT_TOOL,
	HARNESS_RESET_TOOL,
	type HarnessToolsOptions,
	type HarnessToolsSessionState,
	MAX_APPLIES_PER_SESSION,
	makeHarnessApplyOverrideTool,
	makeHarnessInspectTool,
	makeHarnessProposeEditTool,
	makeHarnessResetTool,
	registerHarnessCustomTools,
} from "./tools.ts";

export function registerCustomOverride(pi: ExtensionAPI, options: HarnessToolsOptions = {}): void {
	const resolveAgentDir = () => options.agentDir ?? getAgentDir();
	pi.on("before_agent_start", (_event, ctx) => {
		try {
			refreshTurnHarnessOverride(pi, resolveAgentDir(), ctx.cwd || undefined);
		} catch {
			// fail-closed: keep previous valid snapshot or builtin defaults
		}
		return undefined;
	});
	registerHarnessCustomTools(pi, options);
}
