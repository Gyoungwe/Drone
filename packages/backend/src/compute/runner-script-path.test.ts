import { existsSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { runnerScriptPath } from "./runner-helpers";

describe("runnerScriptPath", () => {
	it("finds the backend's own runner script without a configured path", () => {
		const path = runnerScriptPath({});
		expect(path.endsWith("backend/resources/compute-runner/runner.py")).toBe(true);
		expect(existsSync(path)).toBe(true);
	});

	it("uses an explicitly configured runner path as is", () => {
		expect(runnerScriptPath({ runnerPath: "/opt/drone/runner.py" })).toBe("/opt/drone/runner.py");
	});
});
