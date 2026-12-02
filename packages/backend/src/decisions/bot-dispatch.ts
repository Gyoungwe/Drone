import type { PermissionMode } from "@drone/shared";
import { createLogger } from "../log";
import type { InlineExtension } from "../session-engine/sdk";
import type { SubagentDefinition } from "../tools/subagent/agents";
import type { DecisionPoint } from "./decision-point";
import { DISPATCH_ROUTES, type DispatchRoute } from "./questions";

const log = createLogger("decision-bot-dispatch");

/** Custom message type of the suggestion in the main session's context. */
export const DISPATCH_SUGGESTION_TYPE = "drone-dispatch-suggestion";

/** A route the main bot could delegate to right now, with the name and one-line description sent out. */
export interface DispatchCandidate {
	readonly route: DispatchRoute;
	readonly botName: string;
	readonly description: string;
}

/** Registered routes whose shipped bot is ready and lists that playbook (drafts and copies never count). */
export function dispatchCandidates(agents: readonly SubagentDefinition[]): DispatchCandidate[] {
	const found: DispatchCandidate[] = [];
	for (const [route, target] of Object.entries(DISPATCH_ROUTES) as [
		DispatchRoute,
		(typeof DISPATCH_ROUTES)[DispatchRoute],
	][]) {
		const agent = agents.find(
			(candidate) =>
				candidate.source === "builtin" &&
				candidate.bot?.id === target.botId &&
				candidate.bot.approval === "builtin" &&
				candidate.bot.state === "ready" &&
				candidate.bot.playbooks?.includes(target.playbook),
		);
		if (agent) found.push({ route, botName: agent.name, description: agent.description });
	}
	return found;
}

export interface DispatchSuggestRequest {
	readonly prompt: string;
	readonly cwd: string;
	readonly mode: PermissionMode;
}

/** The suggestion text for the main session's context, or undefined for none (the base behavior). */
export type DispatchSuggest = (request: DispatchSuggestRequest) => Promise<string | undefined>;

export interface DispatchSuggestDeps {
	readonly point: Pick<DecisionPoint, "decide" | "getSettings">;
	readonly discover: (cwd: string) => Promise<SubagentDefinition[]>;
}

/**
 * Main bot delegation landing. Only ever a suggestion: it never dispatches. Off, in full access,
 * failing, unsure, or answering "none" or a route that is not dispatchable now, it suggests nothing.
 */
export function createDispatchSuggestion(deps: DispatchSuggestDeps): DispatchSuggest {
	return async ({ prompt, cwd, mode }) => {
		if (mode === "fullAccess" || !prompt.trim()) return undefined;
		if (!(await deps.point.getSettings()).enabled) return undefined;
		const candidates = dispatchCandidates(await deps.discover(cwd));
		if (!candidates.length) return undefined;
		const list = candidates.map((c) => `${c.route}: ${c.botName} bot. ${c.description}`).join("\n");
		const decision = await deps.point.decide({
			question: "bot-dispatch.v1",
			input: { request: prompt, candidates: list },
		});
		const answer = decision.source === "model" ? decision.verdicts.route : undefined;
		const chosen = candidates.find((candidate) => candidate.route === answer?.value);
		if (!chosen || answer?.confidence == null) return undefined;
		return `Decision model suggestion: hand this request to the ${chosen.botName} bot's ${DISPATCH_ROUTES[chosen.route].playbook} playbook (confidence ${answer.confidence.toFixed(2)}). This is only a suggestion and nothing has been dispatched; decide yourself, and if you delegate, follow the main-delegate playbook.`;
	};
}

/** Main session extension: puts the suggestion, if any, into the context before the model answers. */
export function dispatchSuggestionExtension(
	suggest: DispatchSuggest,
	cwd: string,
	mode: () => PermissionMode,
): InlineExtension {
	return (pi) => {
		pi.on("before_agent_start", async (event) => {
			// Only a user request is routed; extension triggerTurn runs carry no user intent.
			if (event.messageType !== "user") return undefined;
			const content = await suggest({ prompt: event.prompt, cwd, mode: mode() }).catch((error: unknown) => {
				log.warn("dispatch suggestion failed; none shown", { error: String(error) });
				return undefined;
			});
			return content
				? { message: { customType: DISPATCH_SUGGESTION_TYPE, content, display: false } }
				: undefined;
		});
	};
}
