import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { expandDomains } from "./expand.ts";
import type { RouterState } from "./router.ts";

export const PLAN_COMMAND = "plan" as const;
export const RESEARCH_PLANNING_DOMAIN = "research-planning" as const;

export interface PendingPlanPrompt {
	current?: { topic?: string };
}

export function buildPlanGuidanceMessage(topic?: string): string {
	const focus = topic ? ` Focus topic: ${topic}.` : "";
	return [
		`Research planning mode (/${PLAN_COMMAND}): follow \`bio-study-design\` to review groups/n, batch covariates, controls, statistical model, and \`experiment_ledger_read\`, then present a research plan card before freezing via \`evidence_freeze_plan\`.${focus}`,
		"List any missing bioinformatics tools/Skills/MCPs as plain text only; keep plan confirmation strictly separate from extension or compute installation approval.",
	].join(" ");
}

export function consumePendingPlanGuidance(
	pendingPlan: PendingPlanPrompt,
	isUserTurn: boolean,
): string | undefined {
	if (!isUserTurn || !pendingPlan.current) return undefined;
	const { topic } = pendingPlan.current;
	pendingPlan.current = undefined;
	return buildPlanGuidanceMessage(topic);
}

/** Registers `/plan` (0 tool slots): expands `research-planning` and queues hidden next-turn guidance. */
export function registerPlanCommand(
	pi: ExtensionAPI,
	state: RouterState,
	pendingPlan: PendingPlanPrompt,
): void {
	if (typeof pi.registerCommand !== "function") return;
	pi.registerCommand(PLAN_COMMAND, {
		description: "展开研究规划域（research-planning）并按 bio-study-design 生成研究计划卡",
		handler: async (args, ctx) => {
			const hasIndexedSkill = state.entries.some(
				(entry) => entry.kind === "skill" && entry.domain === RESEARCH_PLANNING_DOMAIN,
			);
			expandDomains(
				pi,
				state.entries,
				[RESEARCH_PLANNING_DOMAIN],
				"capability_load",
				hasIndexedSkill ? {} : { explicitSkills: ["bio-study-design"] },
			);
			const topic = typeof args === "string" ? args.trim() || undefined : undefined;
			pendingPlan.current = { topic };
			ctx.ui?.notify?.(
				"已展开研究规划域（research-planning），下一轮将按 bio-study-design 输出研究计划卡。",
				"info",
			);
		},
	});
}
