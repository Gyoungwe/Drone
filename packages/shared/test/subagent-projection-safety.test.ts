import { expect, it } from "vitest";
import { extractSubagentRuns } from "../src/subagent-activity";

it("redacts sensitive values and bounds projected run text without traversing cycles", () => {
	const raw: Record<string, unknown> = {
		runId: "safe-run",
		bot: "analysis",
		status: "running",
		task: `api_key=topsecret ${"task ".repeat(300)}`,
		currentAction: `token=topsecret ${"action ".repeat(300)}`,
		statusText: `password=topsecret ${"error ".repeat(300)}`,
		summary: `Bearer abcdefghijklmnop ${"summary ".repeat(1000)}`,
	};
	raw.self = raw;

	const [run] = extractSubagentRuns({ runs: [raw] }) ?? [];
	expect(run?.task).toContain("api_key=[redacted]");
	expect(run?.task?.length).toBeLessThanOrEqual(1200);
	expect(run?.currentAction).toContain("token=[redacted]");
	expect(run?.currentAction?.length).toBeLessThanOrEqual(400);
	expect(run?.statusText?.length).toBeLessThanOrEqual(800);
	expect(run?.summary).toContain("Bearer [redacted]");
	expect(run?.summary?.length).toBeLessThanOrEqual(4000);
});
