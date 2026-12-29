import { type ExtensionAPI, getAgentDir } from "@earendil-works/pi-coding-agent";
import { refreshTurnHarnessOverride, resetTurnHarnessOverride } from "./runtime.ts";
import { type HarnessToolsOptions, registerHarnessCustomTools } from "./tools.ts";

export { enforceInvariants, formatUnifiedOverrideDiff, mergeOverridePatch } from "./merge.ts";
export {
	applyCustomEvapFromSnapshot,
	applyCustomEvapOverride,
	getTurnHarnessOverride,
	matchCustomDomainAliases,
	refreshTurnHarnessOverride,
	renderCustomPromptAppendix,
	resetTurnHarnessOverride,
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
export {
	createSealedJsonLayer,
	DRONE_SAFE_MODE_ENV,
	HISTORY_FILE_RE,
	isDroneSafeMode,
	MAX_HISTORY_SNAPSHOTS,
	MAX_SEALED_FILE_BYTES,
	readSafeFile,
	realpathNative,
	resolveCanonicalProjectTrust,
	type SealedHistoryEntry,
	type SealedJsonLayerHandle,
	type SealedJsonLayerOptions,
	type SealedJsonLayerPaths,
	type SealedJsonLoadResult,
	type SealedLayerStatus,
	statNoSymlink,
	writeAtomicVerified,
} from "./sealed-json-store.ts";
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
	pi.on("session_start", () => {
		resetTurnHarnessOverride(pi);
	});
	pi.on("session_shutdown", () => {
		resetTurnHarnessOverride(pi);
	});
	pi.on("before_agent_start", (_event, ctx) => {
		try {
			refreshTurnHarnessOverride(pi, resolveAgentDir(), ctx.cwd || undefined);
		} catch {
			// fail-closed: clear stale turn state so we fall back to builtin defaults without cross-session bleed
			resetTurnHarnessOverride(pi);
		}
		return undefined;
	});
	registerHarnessCustomTools(pi, options);
}
