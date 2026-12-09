import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runnerScriptPath } from "./runner-helpers";

const temps: string[] = [];
const prevEnv = process.env.DRONE_CORE_SLOT_DIR;

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	temps.push(dir);
	return dir;
}

afterEach(() => {
	if (prevEnv === undefined) delete process.env.DRONE_CORE_SLOT_DIR;
	else process.env.DRONE_CORE_SLOT_DIR = prevEnv;
	while (temps.length > 0) {
		const dir = temps.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

describe("runnerScriptPath slot-first precedence", () => {
	it("prefers hot-update slot compute-runner over default resources and repo paths", () => {
		const slotDir = makeTempDir("runner-slot-");
		const slotRunner = join(slotDir, "compute-runner", "runner.py");
		mkdirSync(join(slotDir, "compute-runner"), { recursive: true });
		writeFileSync(slotRunner, "# slot runner\n");

		expect(runnerScriptPath({ slotDir })).toBe(slotRunner);

		process.env.DRONE_CORE_SLOT_DIR = slotDir;
		expect(runnerScriptPath({})).toBe(slotRunner);
	});

	it("falls back when slot directory does not contain compute-runner/runner.py", () => {
		const emptySlot = makeTempDir("runner-empty-slot-");
		process.env.DRONE_CORE_SLOT_DIR = emptySlot;
		expect(runnerScriptPath({})).toContain(join("resources", "compute-runner", "runner.py"));
	});
});
