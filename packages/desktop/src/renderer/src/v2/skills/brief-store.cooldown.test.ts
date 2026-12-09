// @vitest-environment jsdom
import type { ResourceBriefInput } from "@drone/shared";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useBriefStore } from "./brief-store";

const SKILL_INPUT: ResourceBriefInput = {
	kind: "skill",
	id: "skill:demo",
	name: "demo",
	description: "Original english description",
};

describe("useBriefStore attempt cooldown across page re-mounts (#12)", () => {
	beforeEach(() => {
		useBriefStore.getState().resetAttempts();
		useBriefStore.setState({ briefs: {}, progress: null });
	});

	it("does not re-run generateResourceBriefs for unchanged failed items on repeated open(), and retries when description changes or user clears", async () => {
		const pi = {
			getResourceBriefs: vi.fn(async () => ({})),
			generateResourceBriefs: vi.fn(async (batch: ResourceBriefInput[]) => ({
				status: "ok" as const,
				results: batch.map((item) => ({ key: `${item.kind}:${item.id}`, error: "brief-rejected" })),
			})),
			setResourceBrief: vi.fn(async () => null),
		};
		vi.stubGlobal("pi", pi);

		await useBriefStore.getState().open([SKILL_INPUT]);
		await vi.waitFor(() => expect(pi.generateResourceBriefs).toHaveBeenCalledTimes(1));

		// Re-opening page with same description should hit cooldown and NOT re-trigger generation
		await useBriefStore.getState().open([SKILL_INPUT]);
		expect(pi.generateResourceBriefs).toHaveBeenCalledTimes(1);

		// Description change produces a new fingerprint -> retries once
		await useBriefStore.getState().open([{ ...SKILL_INPUT, description: "Updated description v2" }]);
		await vi.waitFor(() => expect(pi.generateResourceBriefs).toHaveBeenCalledTimes(2));

		// Clearing brief via save(input, "") clears cooldown for that key -> retries once
		await useBriefStore.getState().save({ ...SKILL_INPUT, description: "Updated description v2" }, "");
		await vi.waitFor(() => expect(pi.generateResourceBriefs).toHaveBeenCalledTimes(3));

		vi.unstubAllGlobals();
	});
});
