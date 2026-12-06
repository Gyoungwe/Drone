import type { SubagentPanelRun } from "@drone/shared";
import { beforeEach, describe, expect, it } from "vitest";
import { findRunForApproval, useSubagentsStore } from "./subagents";

function run(overrides: Partial<SubagentPanelRun>): SubagentPanelRun {
	return {
		runId: "r1",
		dispatchId: "d1",
		parentSessionId: "s1",
		agent: "scout",
		source: "builtin",
		task: "t",
		cwd: "/p",
		requiredTools: [],
		followUp: true,
		status: "running",
		contextState: "none",
		createdAt: 1,
		pendingApprovalIds: [],
		...overrides,
	};
}

beforeEach(() => {
	useSubagentsStore.setState({ runsBySession: {}, focusRunId: null });
});

describe("subagents store", () => {
	it("findRunForApproval：按 pendingApprovalIds 归因审批请求", () => {
		const runs = [run({ runId: "a" }), run({ runId: "b", pendingApprovalIds: ["perm-1"] })];
		expect(findRunForApproval(runs, "perm-1")?.runId).toBe("b");
		expect(findRunForApproval(runs, "perm-9")).toBeUndefined();
	});

	it("applyRun 按 runId 覆盖", () => {
		const store = useSubagentsStore.getState();
		store.applyRun("s1", run({ runId: "a", createdAt: 1 }));
		store.applyRun("s1", run({ runId: "b", createdAt: 2 }));
		store.applyRun("s1", run({ runId: "a", createdAt: 1, status: "done" }));
		const runs = useSubagentsStore.getState().runsBySession.s1 ?? {};
		expect(runs.a?.status).toBe("done");
		expect(runs.b?.status).toBe("running");
	});
});
