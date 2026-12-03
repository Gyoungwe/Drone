import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AGENT_DIR_ENTRIES } from "./agent-entries";
import { DRONE_PRIVATE_ENTRIES, migrateDronePrivateFiles, moveVerified } from "./drone-dir";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function agentDir(): string {
	const root = mkdtempSync(join(tmpdir(), "drone-dir-migration-"));
	roots.push(root);
	return root;
}

const read = (path: string) => readFileSync(path, "utf8");

describe("Drone private files move into drone/ (T762)", () => {
	it("moves old root files and folders, leaves Pi's own files, and is idempotent", () => {
		const dir = agentDir();
		writeFileSync(join(dir, "bot-dispatch.json"), '{"v":1}');
		mkdirSync(join(dir, "compute", "jobs"), { recursive: true });
		writeFileSync(join(dir, "compute", "hosts.json"), "[]");
		writeFileSync(join(dir, "compute", "jobs", "a.json"), "{}");
		for (const own of ["settings.json", "auth.json", "trust.json", "mcp.json"])
			writeFileSync(join(dir, own), "{}");
		migrateDronePrivateFiles(dir);
		expect(read(join(dir, "drone", "bot-dispatch.json"))).toBe('{"v":1}');
		expect(read(join(dir, "drone", "compute", "jobs", "a.json"))).toBe("{}");
		expect(existsSync(join(dir, "bot-dispatch.json"))).toBe(false);
		expect(existsSync(join(dir, "compute"))).toBe(false);
		for (const own of ["settings.json", "auth.json", "trust.json", "mcp.json"])
			expect(existsSync(join(dir, own))).toBe(true);
		migrateDronePrivateFiles(dir);
		expect(read(join(dir, "drone", "bot-dispatch.json"))).toBe('{"v":1}');
	});

	it("does nothing when there is no old data", () => {
		const dir = agentDir();
		migrateDronePrivateFiles(dir);
		expect(existsSync(join(dir, "drone"))).toBe(false);
	});

	it("finishes a migration interrupted after the copy or mid-copy, and never overwrites a differing target", () => {
		const dir = agentDir();
		const drone = join(dir, "drone");
		mkdirSync(join(drone, "memory.migrating"), { recursive: true });
		writeFileSync(join(drone, "memory.migrating", "half"), "partial");
		mkdirSync(join(dir, "memory"));
		writeFileSync(join(dir, "memory", "memory.db"), "db");
		writeFileSync(join(dir, "permissions.json"), '{"rules":{}}');
		writeFileSync(join(drone, "permissions.json"), '{"rules":{}}');
		writeFileSync(join(dir, "workspaces.json"), "old");
		writeFileSync(join(drone, "workspaces.json"), "new");
		migrateDronePrivateFiles(dir);
		expect(read(join(drone, "memory", "memory.db"))).toBe("db");
		expect(existsSync(join(drone, "memory", "half"))).toBe(false);
		expect(existsSync(join(drone, "memory.migrating"))).toBe(false);
		expect(existsSync(join(dir, "permissions.json"))).toBe(false);
		expect(read(join(drone, "workspaces.json"))).toBe("new");
		expect(read(join(dir, "workspaces.json"))).toBe("old");
	});

	it("keeps the old copy when the move fails", () => {
		const dir = agentDir();
		writeFileSync(join(dir, "drone"), "a file where the folder should be");
		writeFileSync(join(dir, "bot-runs.json"), "runs");
		migrateDronePrivateFiles(dir);
		expect(read(join(dir, "bot-runs.json"))).toBe("runs");
		expect(moveVerified(join(dir, "missing.json"), join(dir, "x.json"))).toBe("absent");
	});
});

describe("session sidecars and the storage registry (T762)", () => {
	it("moves session sidecars out of sessions/ and leaves the Pi sessions there", () => {
		const dir = agentDir();
		const project = join(dir, "sessions", "--Users-me-lab--");
		mkdirSync(join(project, "traces"), { recursive: true });
		writeFileSync(join(project, "s1.jsonl"), "pi session");
		writeFileSync(join(project, "s1.jsonl.intents.jsonl"), "intents");
		writeFileSync(join(project, "traces", "trace-s1.jsonl"), "trace");
		migrateDronePrivateFiles(dir);
		const sidecars = join(dir, "drone", "traces", "--Users-me-lab--");
		expect(read(join(sidecars, "trace-s1.jsonl"))).toBe("trace");
		expect(read(join(sidecars, "s1.jsonl.intents.jsonl"))).toBe("intents");
		expect(readdirSync(project)).toEqual(["s1.jsonl"]);
	});

	it("registers every migrated entry under drone/", () => {
		const paths = AGENT_DIR_ENTRIES.map(([, path]) => path);
		for (const name of DRONE_PRIVATE_ENTRIES)
			expect(paths.some((path) => path === `drone/${name}` || path.startsWith(`drone/${name}/`))).toBe(true);
		expect(
			paths.filter(
				(path) => !path.startsWith("drone/") && DRONE_PRIVATE_ENTRIES.some((n) => path.startsWith(n)),
			),
		).toEqual([]);
	});
});
