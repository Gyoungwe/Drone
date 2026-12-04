import type { DecisionPoint } from "./decision-point";

/**
 * Decision-model landings on the host.
 * Bot dispatch suggestions now live in `@gyoungwe/drone-harness` (`router/bot-dispatch.ts`).
 */
export interface DecisionLandings {
	readonly point: DecisionPoint;
}

export function createDecisionLandings(point: DecisionPoint): DecisionLandings {
	return { point };
}
