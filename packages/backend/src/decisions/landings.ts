import type { PermissionMode } from "@drone/shared";
import type { BotRuntime } from "../bots/runtime";
import type { MemoryPlacementJudge } from "../memory/placement";
import { createDispatchSuggestion, type DispatchSuggest } from "./bot-dispatch";
import type { DecisionPoint } from "./decision-point";
import { createMemoryPlacement } from "./memory-placement";

/** What the landings read from the host, lazily (the host may still be under construction). */
export interface DecisionLandingHost {
	readonly sessionPermissions: { getMode(sessionId: string): PermissionMode };
	readonly bots: Pick<BotRuntime, "runs" | "discover">;
}

/** The decision-model landings on the main bot and on memory; each only ever tightens the base. */
export interface DecisionLandings {
	readonly memoryPlacement: MemoryPlacementJudge;
	readonly suggestDispatch: DispatchSuggest;
}

export function createDecisionLandings(point: DecisionPoint, host: DecisionLandingHost): DecisionLandings {
	// A child is judged by its parent's permission mode, as in the tool-risk landing.
	const modeOf = (sessionId: string) =>
		host.sessionPermissions.getMode(host.bots.runs.liveIdentity(sessionId)?.parentSessionId ?? sessionId);
	return {
		memoryPlacement: createMemoryPlacement(point, modeOf),
		suggestDispatch: createDispatchSuggestion({
			point,
			discover: (cwd) => host.bots.discover(cwd, { projectTrusted: false }),
		}),
	};
}
