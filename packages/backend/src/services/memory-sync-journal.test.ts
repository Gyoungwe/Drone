import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { MEMORY_LEDGER_CHANGED_TOPIC, MemorySyncBus } from "./memory-sync-bus";
import { MEMORY_SYNC_JOURNAL_FILE } from "./memory-sync-journal";

vi.mock("node:fs", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs")>();
	return {
		...actual,
		readFileSync: vi.fn(actual.readFileSync),
	};
});

const tempDirs: string[] = [];

function makeTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "drone-sync-journal-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	vi.mocked(readFileSync).mockClear();
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

it("short-circuits pollExternalChanges with 0 readFileSync and 0 JSON.parse when unchanged, then immediately detects external writes", () => {
	const root = makeTempDir();
	const agentDir = join(root, "agent");
	const projA = join(root, "projA");
	const projASecret = join(root, "projA-secret");
	const journalPath = join(agentDir, "drone", MEMORY_SYNC_JOURNAL_FILE);

	const busA = new MemorySyncBus(undefined, { agentDir });
	const busB = new MemorySyncBus(undefined, { agentDir });
	const sessAEvents: unknown[] = [];
	const sessSecretEvents: unknown[] = [];
	const offA = busA.attachSession("sess-a", projA, {
		emit: (t, p) => {
			if (t === MEMORY_LEDGER_CHANGED_TOPIC) sessAEvents.push(p);
		},
	});
	const offSecret = busA.attachSession("sess-secret", projASecret, {
		emit: (t, p) => {
			if (t === MEMORY_LEDGER_CHANGED_TOPIC) sessSecretEvents.push(p);
		},
	});

	// External process writes to shared journal
	busB.publishChange({ scope: "project", projectCwd: projA, kind: "add", deltaSummary: "ProjA only" });
	expect(busA.pollExternalChanges()).toBe(1);
	expect(sessAEvents).toHaveLength(1);
	expect(sessSecretEvents).toHaveLength(0);

	// Subsequent unchanged polls must perform 0 readFileSync and 0 JSON.parse
	const parseSpy = vi.spyOn(JSON, "parse");
	vi.mocked(readFileSync).mockClear();
	parseSpy.mockClear();
	expect(busA.pollExternalChanges()).toBe(0);
	expect(busA.pollExternalChanges()).toBe(0);
	const journalReads = vi
		.mocked(readFileSync)
		.mock.calls.filter((args) => String(args[0]) === journalPath).length;
	expect(journalReads).toBe(0);
	expect(parseSpy).toHaveBeenCalledTimes(0);

	// New external write is immediately detected on next poll
	busB.publishChange({ scope: "global", kind: "update", deltaSummary: "Global updated" });
	expect(busA.pollExternalChanges()).toBe(1);
	expect(sessAEvents).toHaveLength(2);
	expect(sessSecretEvents).toHaveLength(1);

	parseSpy.mockRestore();
	offA();
	offSecret();
});

it("does not swallow concurrent external writes after local append and refuses symlinked journal", () => {
	const root = makeTempDir();
	const agentDir = join(root, "agent");
	const busA = new MemorySyncBus(undefined, { agentDir });
	const busB = new MemorySyncBus(undefined, { agentDir });

	busA.publishChange({ scope: "global", kind: "add", deltaSummary: "Initial A" });
	expect(busB.pollExternalChanges()).toBe(1);

	// Process B writes while Process A has not polled yet, then Process A appends locally
	busB.publishChange({ scope: "global", kind: "add", deltaSummary: "Concurrent B" });
	busA.publishChange({ scope: "global", kind: "add", deltaSummary: "Local A" });

	// Process A must still pick up Concurrent B on next poll
	expect(busA.pollExternalChanges()).toBe(1);
	expect(busA.formatDiffSince(0).text).toContain("Concurrent B");

	// Symlinked journal file must fail closed with 0 readFileSync
	const symlinkRoot = makeTempDir();
	const symlinkAgent = join(symlinkRoot, "agent");
	const dronePath = join(symlinkAgent, "drone");
	mkdirSync(dronePath, { recursive: true });
	const outside = join(symlinkRoot, "outside.jsonl");
	writeFileSync(outside, '{"v":1}\n', "utf8");
	let symlinkCreated = true;
	try {
		symlinkSync(outside, join(dronePath, MEMORY_SYNC_JOURNAL_FILE));
	} catch (err) {
		if (process.platform === "win32" && (err as NodeJS.ErrnoException).code === "EPERM") {
			symlinkCreated = false;
		} else {
			throw err;
		}
	}
	if (symlinkCreated) {
		const busSym = new MemorySyncBus(undefined, { agentDir: symlinkAgent });
		vi.mocked(readFileSync).mockClear();
		expect(busSym.pollExternalChanges()).toBe(0);
		expect(vi.mocked(readFileSync)).not.toHaveBeenCalled();
	}
});
