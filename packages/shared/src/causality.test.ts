import { describe, expect, it } from "vitest";
import { childCausalEnvelope, createCausalEnvelope, runAttemptId } from "./causality";

describe("causal lineage", () => {
	it("validates IDs and derives child events without changing the attempt", () => {
		const root = createCausalEnvelope({ eventId: "event:root", runAttemptId: "run:one" });
		const child = childCausalEnvelope(root, { eventId: "event:child" });
		expect(child).toMatchObject({
			eventId: "event:child",
			causationId: "event:root",
			runAttemptId: "run:one",
		});
		expect(() => createCausalEnvelope({ eventId: "bad id" })).toThrow("Event ID is invalid");
		expect(runAttemptId("run:one")).toBe("run:one");
	});
});
