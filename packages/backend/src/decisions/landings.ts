import type { BotRuntime } from "../bots/runtime";
import { createDispatchSuggestion, type DispatchSuggest } from "./bot-dispatch";
import type { DecisionPoint } from "./decision-point";

/** What the landings read from the host, lazily (the host may still be under construction). */
export interface DecisionLandingHost {
	readonly bots: Pick<BotRuntime, "discover">;
}

/** The decision-model landing on the main bot; it only ever tightens the base. */
export interface DecisionLandings {
	readonly suggestDispatch: DispatchSuggest;
}

export function createDecisionLandings(point: DecisionPoint, host: DecisionLandingHost): DecisionLandings {
	return {
		suggestDispatch: createDispatchSuggestion({
			point,
			discover: (cwd) => host.bots.discover(cwd, { projectTrusted: false }),
		}),
	};
}
