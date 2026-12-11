import { describe, expect, it } from "vitest";
import { memoryProposalSkipReason, proposalHistoryState } from "./recall-proposal-gate.ts";
import { MEMORY_PROPOSAL_ENTRY } from "./recall-types.ts";

describe("memory proposal quality gate", () => {
	it.each(["张泽民", "继续", "都补上", "MPR是什么"])("rejects low-information prompt %s", (userPrompt) => {
		expect(
			memoryProposalSkipReason({
				userPrompt,
				assistantSummary: "解释了用户的问题。",
				toolsUsed: [],
				roundsSinceLastProposal: 8,
			}),
		).toBe("low-information");
	});

	it("allows a documented delivery milestone and cools down ordinary repeated proposals", () => {
		expect(
			memoryProposalSkipReason({
				userPrompt: "继续",
				assistantSummary: "已完成报告交付。",
				toolsUsed: ["deliver_files"],
				roundsSinceLastProposal: 1,
			}),
		).toBeUndefined();
		expect(
			memoryProposalSkipReason({
				userPrompt: "请记住本项目每次绘图都使用 Arial 字体。",
				assistantSummary: "后续绘图将统一采用 Arial 字体。",
				toolsUsed: [],
				roundsSinceLastProposal: 2,
			}),
		).toBe("cooldown");
	});

	it("reconstructs cooldown and compaction milestones from the current branch", () => {
		expect(
			proposalHistoryState([
				{ type: "message", message: { role: "user" } },
				{ type: "custom", customType: MEMORY_PROPOSAL_ENTRY },
				{ type: "message", message: { role: "user" } },
				{ type: "compaction" },
			]),
		).toEqual({ roundsSinceLastProposal: 1, compactionMilestone: true });
	});
});
