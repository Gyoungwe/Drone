import type { PermissionMode } from "@drone/shared";
import { createLogger } from "../log";
import {
	decideMemoryPlacement,
	type MemoryPlacementJudge,
	type PlacementDecision,
	type PlacementInput,
} from "../memory/placement";
import type { Decision, DecisionPoint } from "./decision-point";

const log = createLogger("decision-memory");

/** Why a memory was kept back or narrowed by the model (shown in the tool's "not saved" error). */
export const MODEL_PLACEMENT_REASONS = {
	sensitive: "decision-model-sensitive: it may contain sensitive data; ask the user before keeping it",
	skip: "decision-model-skip: not worth keeping as a durable memory",
	project: "decision-model-project: only useful inside this project",
} as const;

/**
 * Applies model answers to the deterministic placement, only ever tightening it: a confident
 * "sensitive" keeps the memory back; "skip" keeps it back; "project" narrows global to project when a
 * project is open. "Not sensitive", "global" and any fallback leave the deterministic result as it is.
 */
export function tightenPlacement(
	base: PlacementDecision,
	input: PlacementInput,
	layer: Decision | undefined,
	sensitive: Decision | undefined,
): PlacementDecision {
	if (base.layer === "skip") return base;
	if (sensitive?.source === "model" && sensitive.verdicts.sensitive?.value === true)
		return { layer: "skip", sensitive: true, reason: MODEL_PLACEMENT_REASONS.sensitive };
	const wanted = layer?.source === "model" ? layer.verdicts.layer?.value : undefined;
	if (wanted === "skip") return { ...base, layer: "skip", reason: MODEL_PLACEMENT_REASONS.skip };
	if (wanted === "project" && base.layer === "global" && input.projectAvailable)
		return { ...base, layer: "project", reason: MODEL_PLACEMENT_REASONS.project };
	return base;
}

/**
 * Memory placement landing. Sends only the memory's kind and title, never its body. Full access
 * (the session's, or a child's parent's) asks nothing; off, keyless or failing it is the deterministic rule.
 */
export function createMemoryPlacement(
	point: Pick<DecisionPoint, "decide">,
	modeOf: (sessionId: string) => PermissionMode,
): MemoryPlacementJudge {
	return async (input, meta) => {
		const base = decideMemoryPlacement(input);
		if (base.layer === "skip") return base;
		if (meta.sessionId && modeOf(meta.sessionId) === "fullAccess") return base;
		const sent = { kind: meta.kind, title: meta.title };
		const answers = await Promise.all([
			point.decide({ question: "memory-layer.v1", input: sent, defaults: { layer: base.layer } }),
			point.decide({ question: "memory-sensitive.v1", input: sent }),
		]).catch((error: unknown) => {
			log.warn("memory placement check failed; using the rule", { error: String(error) });
			return [undefined, undefined] as const;
		});
		return tightenPlacement(base, input, answers[0], answers[1]);
	};
}
