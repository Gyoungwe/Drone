import { expect, it } from "vitest";
import { mergeSubagentLifecycleUpdate } from "../src/transcript/subagent-reducer";

it("clears stale blocked outcome and needsInputReason when a child resumes running", () => {
	const blocked = mergeSubagentLifecycleUpdate([], {
		type: "subagent_lifecycle",
		runId: "run-resume",
		dispatchId: "disp-1",
		parentSessionId: "parent-1",
		childSessionId: "child-1",
		botName: "analysis",
		lifecycleState: "blocked",
		outcome: "blocked",
		needsInputReason: "Confirm threshold",
		revision: 2,
		resumable: true,
	});
	expect(blocked[0]).toMatchObject({ outcome: "blocked", needsInputReason: "Confirm threshold" });

	const resumed = mergeSubagentLifecycleUpdate(blocked, {
		type: "subagent_lifecycle",
		runId: "run-resume",
		dispatchId: "disp-1",
		parentSessionId: "parent-1",
		childSessionId: "child-1",
		botName: "analysis",
		lifecycleState: "running",
		revision: 3,
		resumable: true,
	});
	expect(resumed[0]?.lifecycleState).toBe("running");
	expect(resumed[0]?.outcome).toBeUndefined();
	expect(resumed[0]?.needsInputReason).toBeUndefined();
});
