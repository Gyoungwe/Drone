import { expect, it } from "vitest";
import { extractSubagentRuns, normalizeSubagentLaunchInputs } from "../src/subagent-activity";
import { emptyStreaming } from "../src/transcript/helpers";
import {
	beginSubagentDispatch,
	finishSubagentDispatch,
	mergeSubagentDispatchUpdate,
	mergeSubagentLifecycleUpdate,
} from "../src/transcript/subagent-reducer";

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

it("merges pi-bots lifecycle events by run id and monotonic revision", () => {
	const first = mergeSubagentLifecycleUpdate([], {
		type: "subagent_lifecycle",
		runId: "run-1",
		dispatchId: "dispatch-1",
		parentSessionId: "parent-1",
		childSessionId: "child-1",
		botName: "analysis",
		lifecycleState: "blocked",
		outcome: "blocked",
		revision: 3,
		resumable: true,
		needsInputReason: "Need a decision",
		handoffId: "handoff-1",
		artifacts: [{ path: "results/report.md", kind: "report" }],
		checksRun: [{ name: "typecheck", status: "passed" }],
		reportPath: "results/report.md",
	});
	expect(first[0]).toMatchObject({
		runId: "run-1",
		lifecycleState: "blocked",
		resumable: true,
		dispatchId: "dispatch-1",
		childSessionId: "child-1",
		handoffId: "handoff-1",
	});
	const stale = mergeSubagentLifecycleUpdate(first, {
		type: "subagent_lifecycle",
		runId: "run-1",
		dispatchId: "dispatch-1",
		parentSessionId: "parent-1",
		childSessionId: "child-1",
		botName: "analysis",
		lifecycleState: "running",
		revision: 2,
		resumable: true,
	});
	expect(stale).toBe(first);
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

it("keeps successful chain runs done when a later run fails", () => {
	const streaming = beginSubagentDispatch(emptyStreaming(), "chain-call", {
		mode: "chain",
		tasks: [
			{ bot: "analysis", task: "Analyze the data" },
			{ bot: "review", task: "Review the analysis" },
		],
	});
	if (!streaming) throw new Error("Expected a chain dispatch");
	const finished = finishSubagentDispatch(
		streaming,
		"chain-call",
		{
			details: {
				mode: "chain",
				runs: [
					{ runId: "analysis-1", bot: "analysis", status: "completed" },
					{ runId: "review-1", bot: "review", status: "failed", error: "Review failed" },
				],
			},
		},
		true,
	);

	expect(finished?.subagentRuns.map(({ status }) => status)).toEqual(["done", "error"]);
});

it("uses the latest sanitized child message as a handoff summary", () => {
	const runs = extractSubagentRuns({
		details: {
			runs: [
				{
					runId: "review-1",
					bot: "review",
					status: "completed",
					handoffId: "handoff-1",
					verdict: "pass",
					activity: {
						seq: 5,
						kind: "message",
						text: "Review passed. api_key=do-not-render",
						status: "done",
						occurredAt: "2026-12-10T00:00:05.000Z",
					},
				},
			],
		},
	});

	expect(runs?.[0]).toMatchObject({
		handoffId: "handoff-1",
		verdict: "pass",
		summary: "Review passed. api_key=[redacted]",
	});
});

it("does not present an aborted child run as completed", () => {
	const [run] =
		extractSubagentRuns({
			runs: [{ runId: "run-aborted", bot: "analysis", status: "aborted" }],
		}) ?? [];
	expect(run?.status).toBe("error");
});

it("matches parallel updates to same-bot tasks by task before run id arrives", () => {
	const streaming = beginSubagentDispatch(emptyStreaming(), "parallel-call", {
		mode: "parallel",
		tasks: [
			{ bot: "review", task: "Review alpha", brief: { goal: "Alpha" }, review_files: ["alpha.md"] },
			{ bot: "review", task: "Review beta", brief: { goal: "Beta" }, review_files: ["beta.md"] },
		],
	});
	if (!streaming) throw new Error("Expected a parallel dispatch");
	const beta = mergeSubagentDispatchUpdate(streaming, "parallel-call", {
		details: {
			runId: "review-beta",
			bot: "review",
			status: "running",
			task: "Review beta",
			brief: { goal: "Beta" },
			reviewFiles: ["beta.md"],
		},
	});
	const both = mergeSubagentDispatchUpdate(
		{ ...streaming, subagentRuns: beta ?? streaming.subagentRuns },
		"parallel-call",
		{
			details: {
				runId: "review-alpha",
				bot: "review",
				status: "running",
				task: "Review alpha",
				brief: { goal: "Alpha" },
				reviewFiles: ["alpha.md"],
			},
		},
	);

	expect(both?.map(({ runId, task, brief, reviewFiles }) => ({ runId, task, brief, reviewFiles }))).toEqual([
		{
			runId: "review-alpha",
			task: "Review alpha",
			brief: { goal: "Alpha" },
			reviewFiles: ["alpha.md"],
		},
		{
			runId: "review-beta",
			task: "Review beta",
			brief: { goal: "Beta" },
			reviewFiles: ["beta.md"],
		},
	]);
});

it("keeps same-bot identical tasks on distinct run ids during parallel updates", () => {
	const streaming = beginSubagentDispatch(emptyStreaming(), "duplicate-call", {
		mode: "parallel",
		tasks: [
			{ bot: "review", task: "Review this report", brief: { goal: "First" }, review_files: ["first.md"] },
			{ bot: "review", task: "Review this report", brief: { goal: "Second" }, review_files: ["second.md"] },
		],
	});
	if (!streaming) throw new Error("Expected parallel dispatch placeholders");
	const first = mergeSubagentDispatchUpdate(streaming, "duplicate-call", {
		details: { runId: "first-run", bot: "review", task: "Review this report", brief: { goal: "First" } },
	});
	const both = mergeSubagentDispatchUpdate(
		{ ...streaming, subagentRuns: first ?? streaming.subagentRuns },
		"duplicate-call",
		{
			details: {
				runs: [
					{
						runId: "first-run",
						bot: "review",
						task: "Review this report",
						brief: { goal: "First updated" },
						reviewFiles: ["first-updated.md"],
					},
					{
						runId: "second-run",
						bot: "review",
						task: "Review this report",
						brief: { goal: "Second updated" },
						reviewFiles: ["second-updated.md"],
					},
				],
			},
		},
	);

	expect(both?.map(({ runId, brief, reviewFiles }) => ({ runId, brief, reviewFiles }))).toEqual([
		{ runId: "first-run", brief: { goal: "First updated" }, reviewFiles: ["first-updated.md"] },
		{ runId: "second-run", brief: { goal: "Second updated" }, reviewFiles: ["second-updated.md"] },
	]);
});
