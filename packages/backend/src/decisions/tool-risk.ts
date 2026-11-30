import { createLogger } from "../log";
import type { DecisionPoint } from "./decision-point";

const log = createLogger("decision-tool-risk");

/**
 * Side-effect tools reviewed after the rules allow them, with the input field holding their command.
 * bash only: ssh already asks the user on every call inside the tool, and the host has no agent tool
 * for compute submission or kernel execution (compute goes through the desktop approval gate).
 */
export const RISK_REVIEWED_TOOLS: Readonly<Record<string, string>> = { bash: "command" };

const LABELS: Readonly<Record<string, string>> = {
	deletesFiles: "may delete or overwrite files",
	changesRemote: "may change remote state",
	usesBilledCompute: "may use billed compute",
	irreversible: "may be hard to undo",
};

/** Returns why an allowed call should be asked instead, or undefined to keep the rule's decision. */
export type ToolRiskReview = (
	toolName: string,
	input: Readonly<Record<string, unknown>>,
) => Promise<string | undefined>;

/**
 * Tool-call risk landing. Only ever tightens: it can turn an allowed call into a user prompt and
 * never the reverse. Off or keyless it changes nothing; any other failure means "ask".
 */
export function createToolRiskReview(point: Pick<DecisionPoint, "decide">): ToolRiskReview {
	return async (toolName, input) => {
		const field = Object.hasOwn(RISK_REVIEWED_TOOLS, toolName) ? RISK_REVIEWED_TOOLS[toolName] : undefined;
		const command = field ? input[field] : undefined;
		if (typeof command !== "string" || !command.trim()) return undefined;
		const decision = await point
			.decide({ question: "tool-risk.v1", input: { toolName, command } })
			.catch((error: unknown) => {
				log.warn("decision point failed; asking the user", toolName, error);
				return undefined;
			});
		if (!decision) return "Decision model check failed; asking by rule.";
		if (decision.reason === "disabled" || decision.reason === "no-key") return undefined;
		if (decision.source === "fallback")
			return `Decision model unavailable (${decision.reason}); asking by rule.`;
		const hits = Object.entries(decision.verdicts)
			.filter(([, answer]) => answer.value === true)
			.map(([id, answer]) => `${LABELS[id] ?? id} (${(answer.confidence ?? 0).toFixed(2)})`);
		return hits.length ? `Decision model: ${hits.join("; ")}.` : undefined;
	};
}
