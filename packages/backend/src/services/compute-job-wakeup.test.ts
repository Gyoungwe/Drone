import type { JobRecord } from "@drone/compute";
import { describe, expect, it, vi } from "vitest";
import type { ComputeEvent } from "./compute";
import { attachComputeJobWakeup, type ComputeJobFinishedPayload } from "./compute-job-wakeup";

function createWakeupHarness(job: JobRecord | null, nowMs = 1_700_000_095_000) {
	let handler: ((event: ComputeEvent) => void) | null = null;
	const emitted: Array<{ topic: string; payload: ComputeJobFinishedPayload }> = [];
	const detach = attachComputeJobWakeup({
		compute: {
			onEvent: (fn) => {
				handler = fn;
				return () => {
					handler = null;
				};
			},
			getJob: vi.fn(async () => job),
		},
		waitRelay: {
			emitInternalEvent: async (topic, payload) => {
				emitted.push({ topic, payload });
			},
		},
		now: () => nowMs,
	});
	return { emit: (e: ComputeEvent) => handler?.(e), emitted, detach };
}

describe("attachComputeJobWakeup", () => {
	it("emits standardized compute.job_finished payload and deduplicates", async () => {
		const jobRecord = {
			jobId: "job-slurm-42",
			hostAlias: "hpc-slurm",
			scheduler: "slurm",
			schedulerJobId: "99210",
			exitCode: 0,
			maxRss: "18432K",
			outputDir: "/work/results/job-slurm-42",
			startedAt: 1_700_000_000_000,
			finishedAt: 1_700_000_090_000,
		} as unknown as JobRecord;
		const h = createWakeupHarness(jobRecord);
		h.emit({ id: "e1", jobId: "job-slurm-42", type: "status", status: "running", at: 1_700_000_010_000 });
		expect(h.emitted).toHaveLength(0);
		h.emit({ id: "e2", jobId: "job-slurm-42", type: "status", status: "succeeded", at: 1_700_000_090_000 });
		h.emit({ id: "e3", jobId: "job-slurm-42", type: "status", status: "succeeded", at: 1_700_000_091_000 });
		await vi.waitFor(() => expect(h.emitted).toHaveLength(1));
		expect(h.emitted[0]?.payload).toMatchObject({
			jobId: "job-slurm-42",
			status: "succeeded",
			exitCode: 0,
			outputDir: "/work/results/job-slurm-42",
			elapsedMs: 90_000,
			scheduler: "slurm",
			schedulerJobId: "99210",
			maxRss: "18432K",
		});
		h.detach();
	});

	it("wakes on cancelled events even when status field is omitted", async () => {
		const h = createWakeupHarness(null, 1_700_000_123_000);
		h.emit({ id: "e4", jobId: "job-pbs-9", type: "cancelled", at: 1_700_000_120_000 });
		await vi.waitFor(() => expect(h.emitted).toHaveLength(1));
		expect(h.emitted[0]).toEqual({
			topic: "compute.job_finished",
			payload: { jobId: "job-pbs-9", status: "cancelled", finishedAt: 1_700_000_120_000 },
		});
		h.detach();
	});

	it("swallows relay rejection safely and stops emitting after detach", async () => {
		const box: { handler: ((event: ComputeEvent) => void) | null } = { handler: null };
		const emitInternalEvent = vi.fn(async () => {
			throw new Error("relay unavailable");
		});
		const detach = attachComputeJobWakeup({
			compute: {
				onEvent: (fn) => {
					box.handler = fn;
					return () => {
						box.handler = null;
					};
				},
				getJob: vi.fn(async () => null),
			},
			waitRelay: { emitInternalEvent },
			now: () => 1_700_000_200_000,
		});
		box.handler?.({ id: "e5", jobId: "job-fail-1", type: "status", status: "failed", at: 1_700_000_200_000 });
		await vi.waitFor(() => expect(emitInternalEvent).toHaveBeenCalledTimes(1));
		detach();
		expect(box.handler).toBeNull();
	});
});
