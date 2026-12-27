import { mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import {
	addMemoryConflict,
	listMemoryConflicts,
	memoryConflictsPath,
	readMemoryPolicy,
	resolveMemoryConflict,
	toggleLayer1LockFallback,
	writeMemoryPolicy,
} from "./memory-conflicts-store";

const tempDirs: string[] = [];

function makeTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "drone-mem-cnf-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

it("persists conflicts at 0o600, deduplicates, isolates projects, and resolves atomically", async () => {
	const agentDir = makeTempDir();
	const projA = join(agentDir, "proj-a");
	const projB = join(agentDir, "proj-b");

	const c1 = await addMemoryConflict(agentDir, {
		layer: "project",
		projectCwd: projA,
		reason: "touches_locked_rule",
		existingId: "cp_12345678",
		existingText: "Always use Arial 8pt",
		existingLocked: true,
		candidateText: "Use Comic Sans 12pt",
		candidateOrigin: "ask_user",
	});
	// Duplicate open conflict returns same item
	const c1Dup = await addMemoryConflict(agentDir, {
		layer: "project",
		projectCwd: projA,
		reason: "touches_locked_rule",
		existingId: "cp_12345678",
		existingText: "Always use Arial 8pt",
		existingLocked: true,
		candidateText: "Use Comic Sans 12pt",
		candidateOrigin: "ask_user",
	});
	expect(c1Dup.conflictId).toBe(c1.conflictId);
	if (process.platform !== "win32") {
		expect(statSync(memoryConflictsPath(agentDir)).mode & 0o777).toBe(0o600);
	}

	await addMemoryConflict(agentDir, {
		layer: "project",
		projectCwd: projB,
		reason: "contradicts_high_confidence_rule",
		existingText: "Run on hpc-1",
		existingLocked: false,
		candidateText: "Run on hpc-2",
		candidateOrigin: "sleep_tidy",
	});

	expect(listMemoryConflicts(agentDir, { projectCwd: projA })).toHaveLength(1);
	expect(listMemoryConflicts(agentDir, { projectCwd: projB })).toHaveLength(1);

	let appliedDecision: string | undefined;
	const resolved = await resolveMemoryConflict(agentDir, c1.conflictId, "adopt_new", (_c, d) => {
		appliedDecision = d;
	});
	expect(appliedDecision).toBe("adopt_new");
	expect(resolved.conflict.decision).toBe("adopt_new");
	expect(listMemoryConflicts(agentDir, { projectCwd: projA })).toHaveLength(0);
});

it("reads default auto_reversible policy and persists strict_approval", () => {
	const agentDir = makeTempDir();
	expect(readMemoryPolicy(agentDir)).toEqual({ mode: "auto_reversible" });
	expect(writeMemoryPolicy(agentDir, { mode: "strict_approval" })).toEqual({ mode: "strict_approval" });
	expect(readMemoryPolicy(agentDir)).toEqual({ mode: "strict_approval" });
});

it("refuses symlinked drone dir or Layer 1 files and rejects reserved files", () => {
	const agentDir = makeTempDir();
	const outside = makeTempDir();
	symlinkSync(outside, join(agentDir, "drone"));
	expect(() => writeMemoryPolicy(agentDir, { mode: "strict_approval" })).toThrow(/symlink/i);

	const cleanAgent = makeTempDir();
	const memDir = join(cleanAgent, "pi-core", "memory");
	mkdirSync(memDir, { recursive: true });
	expect(() => toggleLayer1LockFallback(memDir, "core-profile.md", true)).toThrow(/Unsupported/);
	const target = join(outside, "victim.md");
	writeFileSync(target, "---\nname: Victim\n---\nbody\n", "utf8");
	symlinkSync(target, join(memDir, "linked.md"));
	expect(() => toggleLayer1LockFallback(memDir, "linked.md", true)).toThrow(/symlink/i);
});

it("redacts secrets in candidateMeta and deduplicates equivalent project paths", async () => {
	const cleanAgent = makeTempDir();
	const proj = join(cleanAgent, "proj");
	mkdirSync(proj, { recursive: true });
	const first = await addMemoryConflict(cleanAgent, {
		layer: "project",
		projectCwd: proj,
		reason: "touches_locked_rule",
		existingText: "Rule A",
		existingLocked: true,
		candidateText: "Rule B",
		candidateOrigin: "ask_user",
		candidateMeta: { title: "Token ghp_1234567890abcdefghij1234567890abcdef" },
	});
	expect(String(first.candidateMeta?.title ?? "")).not.toContain("ghp_1234567890");
	const dupSlash = await addMemoryConflict(cleanAgent, {
		layer: "project",
		projectCwd: `${proj}/`,
		reason: "touches_locked_rule",
		existingText: "Rule A",
		existingLocked: true,
		candidateText: "Rule B",
		candidateOrigin: "ask_user",
	});
	expect(dupSlash.conflictId).toBe(first.conflictId);
});
