import { describe, expect, it } from "vitest";
import { extractChainNodesFromRuns, extractTaskFromSubagentArgs } from "./chain-trajectory";
import type { ProcessStep } from "./process-model";

describe("T917 review: task backfill never cross-wires dispatches", () => {
	const botStep = (id: string, args: unknown): ProcessStep => ({
		id,
		kind: "bot",
		verb: "bot",
		tool: "subagent",
		target: "review",
		status: "done",
		detail: JSON.stringify(args),
		output: "",
	});

	it("maps parallel tasks[] runs to their own entry, not to the next bot step", () => {
		const steps = [
			botStep("s-par", {
				tasks: [
					{ agent: "analysis", task: "任务A" },
					{ agent: "review", task: "任务B" },
				],
			}),
			botStep("s-seq", { bot: "literature", task: "任务C" }),
		];
		const runs = [
			{ key: "k1", agent: "analysis", runId: "r1", from: "main", to: "analysis", status: "done" as const },
			{ key: "k2", agent: "review", runId: "r2", from: "main", to: "review", status: "done" as const },
			{
				key: "k3",
				agent: "literature",
				runId: "r3",
				from: "main",
				to: "literature",
				status: "done" as const,
			},
		];
		const nodes = extractChainNodesFromRuns(runs, [], steps);
		expect(Object.fromEntries(nodes.map((n) => [n.runId, n.task]))).toEqual({
			r1: "任务A",
			r2: "任务B",
			r3: "任务C",
		});
	});

	it("keeps the step-derived task and skips positional guessing when counts disagree", () => {
		const steps = [botStep("s1", { bot: "review", task: "真实任务" })];
		const existing = [
			{
				id: "r2",
				runId: "r2",
				from: "main",
				to: "review",
				status: "done" as const,
				depth: 0,
				task: "真实任务",
			},
		];
		const runs = [
			{ key: "k1", agent: "analysis", runId: "r1", from: "main", to: "analysis", status: "done" as const },
			{ key: "k2", agent: "review", runId: "r2", from: "main", to: "review", status: "done" as const },
		];
		const nodes = extractChainNodesFromRuns(runs, existing, steps);
		expect(nodes.find((n) => n.runId === "r2")?.task).toBe("真实任务");
		expect(nodes.find((n) => n.runId === "r1")?.task).toBeUndefined();
	});

	it("does not hand the top-level task to nested chain entries of a single dispatch", () => {
		expect(extractTaskFromSubagentArgs('{"bot":"review","task":"顶层任务"}', 1)).toBeUndefined();
		expect(extractTaskFromSubagentArgs('{"tasks":[{"task":"只有一条"}]}', 3)).toBeUndefined();
	});
});
