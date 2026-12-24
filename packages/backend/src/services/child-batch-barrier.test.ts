import { expect, it, vi } from "vitest";
import { BATCH_FLUSH_REASONS, ChildBatchBarrier } from "./child-batch-barrier";
import { buildBatchWakeupDetails, isTerminalBatchState } from "./child-batch-meta";

it("exposes all 5 authoritative BATCH_FLUSH_REASONS in protocol order", () => {
	expect(BATCH_FLUSH_REASONS).toEqual(["all_settled", "needs_input", "blocked", "failed", "timeout"]);
	expect(isTerminalBatchState("finished")).toBe(true);
	expect(isTerminalBatchState("running")).toBe(false);
	expect(
		buildBatchWakeupDetails({
			batchId: "b-meta",
			flushSeq: 2,
			reason: "failed",
			settledCount: 2,
			totalCount: 2,
			runningCount: 0,
		}),
	).toMatchObject({
		v: 1,
		kind: "batch",
		batchId: "b-meta",
		reason: "failed",
		key: "batch:b-meta:2:failed",
	});
});

it.each([
	["all_settled", "completed", "completed"],
	["needs_input", "completed", "needs_input"],
	["blocked", "completed", "blocked"],
	["failed", "completed", "failed"],
] as const)(
	"resolves %s reason consistently with pi-bots protocol and zero-domain fallback",
	(expected, s1, s2) => {
		for (const extensionRoots of [undefined, [] as string[]]) {
			const barrier = new ChildBatchBarrier({ extensionRoots });
			barrier.registerMember({
				parentSessionId: "p1",
				batchId: `b-${expected}`,
				runId: "r1",
				expectedCount: 2,
			});
			barrier.registerMember({
				parentSessionId: "p1",
				batchId: `b-${expected}`,
				runId: "r2",
				expectedCount: 2,
			});
			const first = barrier.recordSettled({
				parentSessionId: "p1",
				batchId: `b-${expected}`,
				runId: "r1",
				key: "r1:1",
				status: s1,
				summary: "ok",
			});
			expect(first.action).toBe("buffered");
			const second = barrier.recordSettled({
				parentSessionId: "p1",
				batchId: `b-${expected}`,
				runId: "r2",
				key: "r2:1",
				status: s2,
				summary: "second",
			});
			expect(second.action).toBe("flush");
			if (second.action !== "flush") continue;
			expect(second.reason).toBe(expected);
			expect(second.key).toBe(`batch:b-${expected}:1:${expected}`);
			expect(second.text).toContain(`[subagent-batch b-${expected}] reason=${expected}`);
		}
	},
);

it("flushes with timeout reason in zero-domain fallback mode", async () => {
	vi.useFakeTimers();
	try {
		const flushed: Array<{ key: string; text: string }> = [];
		const barrier = new ChildBatchBarrier({
			defaultTimeoutMs: 50,
			extensionRoots: [],
			onTimeoutFlush: (_pid, key, text) => {
				flushed.push({ key, text });
			},
		});
		barrier.registerMember({ parentSessionId: "p1", batchId: "b-to", runId: "r1", expectedCount: 2 });
		barrier.registerMember({ parentSessionId: "p1", batchId: "b-to", runId: "r2", expectedCount: 2 });
		await vi.advanceTimersByTimeAsync(60);
		expect(flushed).toHaveLength(1);
		expect(flushed[0]?.key).toBe("batch:b-to:1:timeout");
		expect(flushed[0]?.text).toContain("reason=timeout");
	} finally {
		vi.useRealTimers();
	}
});
