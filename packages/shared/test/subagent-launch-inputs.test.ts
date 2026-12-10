import { expect, it } from "vitest";
import { normalizeSubagentLaunchInputs } from "../src/subagent-activity";

const launchArgs = {
	bot: "analysis",
	task: "Inspect the results",
	brief: { goal: "Compare results", ignoredSchema: "not copied" },
	review_files: ["results.csv"],
	tasks: [
		{ bot: "review", task: "Check the report" },
		{ agent: "knowledge", playbook: "Find sources" },
	],
	chain: [{ agent: "review", task: "Verify the citations" }],
};

it("normalizes bot and agent aliases from single, parallel, and chain dispatches", () => {
	expect(normalizeSubagentLaunchInputs(launchArgs)).toEqual([
		{
			agent: "analysis",
			task: "Inspect the results",
			brief: { goal: "Compare results" },
			reviewFiles: ["results.csv"],
		},
		{
			agent: "review",
			task: "Check the report",
			brief: { goal: "Compare results" },
			reviewFiles: ["results.csv"],
		},
		{
			agent: "knowledge",
			task: "Find sources",
			brief: { goal: "Compare results" },
			reviewFiles: ["results.csv"],
			playbook: "Find sources",
		},
		{
			agent: "review",
			task: "Verify the citations",
			brief: { goal: "Compare results" },
			reviewFiles: ["results.csv"],
		},
	]);
});

it("uses only the selected dispatch mode and does not inherit ignored root fields", () => {
	expect(
		normalizeSubagentLaunchInputs({
			mode: "parallel",
			bot: "ignored-root-bot",
			task: "ignored-root-task",
			brief: { goal: "ignored-root-brief" },
			review_files: ["ignored-root.md"],
			tasks: [
				{
					agent: "review",
					task: "Review this file",
					brief: { goal: "Use the per-task brief" },
					review_files: ["report.md"],
				},
			],
		}),
	).toEqual([
		{
			agent: "review",
			task: "Review this file",
			brief: { goal: "Use the per-task brief" },
			reviewFiles: ["report.md"],
		},
	]);
	expect(
		normalizeSubagentLaunchInputs({
			mode: "chain",
			bot: "ignored-root-bot",
			task: "ignored-root-task",
			chain: [{ bot: "analysis", task: "Analyze this file" }],
		}),
	).toEqual([{ agent: "analysis", task: "Analyze this file" }]);
});
