import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { runnerScriptPath } from "./runner-helpers";

describe("runnerScriptPath", () => {
	it("finds the backend's own runner script without a configured path", () => {
		const path = runnerScriptPath({});
		expect(path.replaceAll("\\", "/").endsWith("backend/resources/compute-runner/runner.py")).toBe(true);
		expect(existsSync(path)).toBe(true);
	});

	it("uses an explicitly configured runner path as is", () => {
		const custom = resolve("/opt/drone/runner.py");
		expect(runnerScriptPath({ runnerPath: custom })).toBe(custom);
	});
});
