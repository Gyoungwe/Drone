import type { DispatchEvent } from "@drone/shared";
import { createLogger } from "../log";
import type { DecisionPoint } from "./decision-point";
import { ROUTINE_RUN_MIN_SCORE } from "./questions";

const log = createLogger("decision-routine");

/** What the screen sees of a routine task: who runs it and what it does (user-written metadata only). */
export interface ScreenedRoutine {
	readonly botName: string;
	readonly routineName?: string;
	readonly goal: string;
}

/** The screen's verdict: run or not, the score and threshold for the log, and why when it fell back. */
export interface RoutineScreening {
	readonly run: boolean;
	readonly decision: DispatchEvent["decision"];
	readonly reason?: string;
}

export type RoutineScreen = (routine: ScreenedRoutine) => Promise<RoutineScreening>;

const UNSCORED: DispatchEvent["decision"] = { score: null, threshold: null };

/**
 * Routine screening landing, asked by the host dispatcher before a routine run starts. It can only
 * hold a run back: a confident score below the threshold skips this run. Off, it is the base (runs,
 * nothing logged); keyless, failing or unsure, it runs as scheduled and the log says why.
 */
export function createRoutineScreen(point: Pick<DecisionPoint, "decide">): RoutineScreen {
	return async (routine) => {
		const decision = await point
			.decide({
				question: "routine-screening.v1",
				input: { bot: routine.botName, routine: routine.routineName ?? "", goal: routine.goal },
			})
			.catch((error: unknown) => {
				log.warn("routine screening failed; running as scheduled", { error: String(error) });
				return undefined;
			});
		if (!decision)
			return {
				run: true,
				decision: UNSCORED,
				reason: "screening-fallback: the decision check failed; ran as scheduled",
			};
		if (decision.source === "fallback")
			return decision.reason === "disabled"
				? { run: true, decision: UNSCORED }
				: {
						run: true,
						decision: UNSCORED,
						reason: `screening-fallback: decision model unavailable (${decision.reason}); ran as scheduled`,
					};
		const score = Number(decision.verdicts.worth?.value);
		const scored = { score, threshold: ROUTINE_RUN_MIN_SCORE };
		return score < ROUTINE_RUN_MIN_SCORE
			? {
					run: false,
					decision: scored,
					reason: `screened-out: the decision model scored this run ${score.toFixed(2)}, below the threshold ${ROUTINE_RUN_MIN_SCORE}`,
				}
			: { run: true, decision: scored };
	};
}
