import { expect, it } from "vitest";
import { extractSubagentRuns, normalizeSubagentLaunchInputs } from "../src/subagent-activity";
import { emptyStreaming } from "../src/transcript/helpers";
import {
	beginSubagentDispatch,
	finishSubagentDispatch,
	mergeSubagentDispatchUpdate,
} from "../src/transcript/subagent-reducer";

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

const expandedRuns = {
	runs: [
		{
			runId: "run-review",
			bot: "review",
			status: "done",
			brief: { goal: "Review this report", scope: ["methods", "results"], extra: "ignored" },
			review_files: ["report.md"],
			verdict: "revise",
			blockingCount: 2,
			handoffId: "handoff-1",
			summary: "Two changes are needed.",
			artifactPaths: { report: "report.md" },
			recentActivities: [
				{
					seq: 1,
					kind: "tool",
					toolCallId: "tool-1",
					toolName: "read",
					argsSummary: "path=report.md",
					status: "done",
					occurredAt: "2026-12-10T00:00:00.000Z",
				},
				{
					seq: 2,
					kind: "tool",
					toolCallId: "private",
					toolName: "thinking",
					argsSummary: "private",
					status: "done",
					occurredAt: "2026-12-10T00:00:01.000Z",
				},
				{
					seq: 3,
					kind: "tool",
					toolCallId: "tool-1",
					toolName: "read",
					argsSummary: "api_key=secret-value",
					status: "done",
					occurredAt: "2026-12-10T00:00:02.000Z",
				},
			],
		},
		{
			runId: "run-analysis",
			agent: "analysis",
			status: "running",
			stepCount: 4,
			currentAction: "Compare tables",
		},
	],
};

const terminalWrapper = {
	content: [{ type: "text", text: "[review run-review] Two findings need changes." }],
	details: {
		runs: [
			{
				runId: "run-review",
				bot: "review",
				status: "completed",
				brief: {
					verification: "Compare each finding with the cited file",
					deliverables: "Revised report",
				},
				handoffId: "handoff-review",
				handoff: { report: { verdict: "issue", blockingCount: 2 } },
			},
		],
	},
};

const progressUpdate = {
	details: {
		runId: "run-1",
		status: "running",
		stepCount: 2,
		currentAction: "Read results.csv",
		activity: {
			seq: 1,
			kind: "tool",
			toolCallId: "tool-1",
			toolName: "read",
			argsSummary: "results.csv",
			status: "running",
			occurredAt: "2026-12-10T00:00:03.000Z",
		},
	},
};

const terminalResult = {
	details: {
		runs: [
			{
				runId: "run-1",
				bot: "analysis",
				status: "done",
				summary: "Results match.",
				artifactPaths: ["results.csv"],
			},
		],
	},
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

it("expands terminal runs, keeps explicit review verdicts, and filters private activity", () => {
	const runs = extractSubagentRuns(expandedRuns);
	expect(runs).toHaveLength(2);
	expect(runs?.[0]).toMatchObject({
		runId: "run-review",
		status: "done",
		verdict: "revise",
		blockingCount: 2,
		handoffId: "handoff-1",
		summary: "Two changes are needed.",
		reviewFiles: ["report.md"],
		brief: { goal: "Review this report", scope: ["methods", "results"] },
		artifactPaths: ["report.md"],
	});
	expect(runs?.[0]?.recentActivities).toHaveLength(1);
	expect(runs?.[0]?.recentActivities?.[0]?.seq).toBe(3);
	expect(runs?.[0]?.recentActivities?.[0]?.argsSummary).toContain("[redacted]");
	expect(runs?.[1]?.status).toBe("running");
});

it("keeps identical parallel tasks and projects wrapped result summary and verdict", () => {
	expect(
		normalizeSubagentLaunchInputs({
			tasks: [
				{ bot: "review", task: "Review the same report" },
				{ bot: "review", task: "Review the same report" },
			],
		}),
	).toHaveLength(2);
	expect(extractSubagentRuns(terminalWrapper)?.[0]).toMatchObject({
		status: "done",
		summary: "Two findings need changes.",
		verdict: "issue",
		blockingCount: 2,
		handoffId: "handoff-review",
		brief: {
			verify: "Compare each finding with the cited file",
			report: "Revised report",
		},
	});
});

it("preserves old result shapes and merges live and terminal updates by run id", () => {
	expect(
		extractSubagentRuns({
			results: [{ agent: "analysis", sessionFile: "/tmp/child.jsonl", exitCode: 0 }],
		})?.[0],
	).toMatchObject({ agent: "analysis", status: "done", sessionFile: "/tmp/child.jsonl" });
	const initial = beginSubagentDispatch(emptyStreaming(), "call-1", {
		tasks: [{ bot: "analysis", task: "Compare data", brief: { goal: "Check results" } }],
	});
	if (!initial) throw new Error("Expected one dispatched subagent");
	const updated = mergeSubagentDispatchUpdate(initial, "call-1", progressUpdate);
	expect(updated?.[0]).toMatchObject({
		runId: "run-1",
		status: "running",
		stepCount: 2,
		currentAction: "Read results.csv",
	});
	const finished = finishSubagentDispatch(
		{ ...initial, subagentRuns: updated ?? [] },
		"call-1",
		terminalResult,
		false,
	);
	expect(finished?.subagentRuns[0]).toMatchObject({
		runId: "run-1",
		status: "done",
		summary: "Results match.",
		artifactPaths: ["results.csv"],
		stepCount: 2,
	});
});
