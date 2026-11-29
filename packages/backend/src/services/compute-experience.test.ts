import type { JobRecord } from "@drone/compute";
import type { ExperienceStorePort, TerminalJobExperienceInput } from "@gyoungwe/plugin-api/knowledge";
import { describe, expect, it } from "vitest";
import type { ComputeEvent } from "./compute";
import { createComputeExperienceRecorder } from "./compute-experience";

function job(status: JobRecord["status"] = "succeeded"): JobRecord {
	return {
		jobId: "compute-1",
		hostAlias: "local",
		spec: {
			jobId: "compute-1",
			hostAlias: "local",
			workflow: { name: "nf-core/rnaseq", version: "3.18.0" },
		},
		status,
		createdAt: Date.parse("2026-10-03T00:00:00.000Z"),
		updatedAt: Date.parse("2026-10-03T00:01:00.000Z"),
		remoteId: "remote-1",
	};
}

function syntheticStore() {
	const records: Array<TerminalJobExperienceInput & { status: "observed" }> = [];
	const store: ExperienceStorePort = {
		record: async () => {
			throw new Error("Synthetic store is passed through to recordTerminalJobExperience");
		},
	};
	const recordTerminalJobExperience = async (
		target: ExperienceStorePort,
		input: TerminalJobExperienceInput,
	) => {
		expect(target).toBe(store);
		records.push({ ...input, status: "observed" });
	};
	return { store, records, recordTerminalJobExperience };
}

describe("compute experience bridge", () => {
	it("adapts terminal observations through the knowledge store port", async () => {
		const { store, records, recordTerminalJobExperience } = syntheticStore();
		const recorder = createComputeExperienceRecorder({
			store,
			recordTerminalJobExperience,
			topicId: "topic-a",
		});
		const event: ComputeEvent = {
			id: "observation-1",
			jobId: "compute-1",
			type: "status",
			status: "succeeded",
			at: Date.parse("2026-10-03T00:01:00.000Z"),
		};

		await recorder.record(event, job());

		expect(records).toHaveLength(1);
		expect(records[0]).toMatchObject({
			jobId: "compute-1",
			featureKey: "nf-core:rnaseq",
			workflow: "nf-core/rnaseq",
			workflowRevision: "3.18.0",
			topicId: "topic-a",
			status: "observed",
			outcome: "success",
		});
	});

	it("records verified artifact references from collection events", async () => {
		const { store, records, recordTerminalJobExperience } = syntheticStore();
		const recorder = createComputeExperienceRecorder({ store, recordTerminalJobExperience });
		await recorder.record(
			{
				id: "observation-2",
				jobId: "compute-1",
				type: "collected",
				status: "succeeded",
				at: Date.parse("2026-10-03T00:01:00.000Z"),
				artifacts: [{ path: "results/report.json", bytes: 12, sha256: "a".repeat(64) }],
			},
			job(),
		);

		const [record] = records;
		expect(record?.artifactRefs).toEqual([
			{ path: "results/report.json", bytes: 12, sha256: "a".repeat(64) },
		]);
		expect(record?.provenance?.observationId).toBe("observation-2");
	});
});
