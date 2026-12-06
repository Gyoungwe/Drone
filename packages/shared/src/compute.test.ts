import { Check } from "typebox/value";
import { describe, expect, it } from "vitest";
import { type ComputeAuthorization, ComputeAuthorizationSchema } from "./compute";

const authorization: ComputeAuthorization = {
	hosts: ["slurm-a"],
	remoteRead: ["/data/in"],
	remoteWrite: ["/data/out"],
	workflows: ["rnaseq"],
	budget: { maxCoreHours: 10, maxWalltimeMinutes: 60, maxConcurrentJobs: 2, maxDiskGb: 20 },
};

describe("compute authorization", () => {
	it("accepts the canonical task block and rejects malformed values", () => {
		expect(Check(ComputeAuthorizationSchema, authorization)).toBe(true);
		expect(Check(ComputeAuthorizationSchema, { ...authorization, hosts: ["bad host"] })).toBe(false);
		expect(
			Check(ComputeAuthorizationSchema, {
				...authorization,
				budget: { ...authorization.budget, maxConcurrentJobs: 0 },
			}),
		).toBe(false);
	});
});
