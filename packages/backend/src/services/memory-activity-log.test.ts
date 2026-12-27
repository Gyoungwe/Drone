import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { createMockPiCoreLib } from "../nsh-host/handlers/memory-lifecycle.test-utils";
import {
	appendMemoryActivity,
	listMemoryActivity,
	MAX_MEMORY_ACTIVITY_ENTRIES,
	MemoryActivityError,
	memoryActivityLogPath,
	undoMemoryActivity,
} from "./memory-activity-log";

const tempDirs: string[] = [];

function makeTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "drone-mem-act-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

it("enforces 0o600 permissions, redacts credentials, and caps at 100 entries", async () => {
	const agentDir = makeTempDir();
	const first = await appendMemoryActivity(agentDir, {
		layer: "global",
		riskTier: "L1_AUTO",
		origin: "auto_chat",
		action: "add",
		summary: "Saved token ghp_1234567890abcdefghij1234567890abcdef for CI",
	});
	expect(first.summary).not.toContain("ghp_1234567890");
	if (process.platform !== "win32") {
		expect(statSync(memoryActivityLogPath(agentDir)).mode & 0o777).toBe(0o600);
	}
	for (let i = 0; i < MAX_MEMORY_ACTIVITY_ENTRIES + 12; i += 1) {
		await appendMemoryActivity(agentDir, {
			layer: "global",
			riskTier: "L1_AUTO",
			origin: "auto_chat",
			action: "add",
			summary: `Entry #${i}`,
		});
	}
	const all = listMemoryActivity(agentDir, { limit: 200 });
	expect(all).toHaveLength(MAX_MEMORY_ACTIVITY_ENTRIES);
	expect(all[0]?.summary).toBe(`Entry #${MAX_MEMORY_ACTIVITY_ENTRIES + 11}`);
});

it("refuses symlinked log files", async () => {
	const agentDir = makeTempDir();
	const target = join(agentDir, "real.jsonl");
	writeFileSync(target, "", "utf8");
	mkdirSync(join(agentDir, "drone"), { recursive: true });
	symlinkSync(target, memoryActivityLogPath(agentDir));
	await expect(
		appendMemoryActivity(agentDir, {
			layer: "global",
			riskTier: "L1_AUTO",
			origin: "tool_save",
			action: "add",
			summary: "Should fail",
		}),
	).rejects.toMatchObject({ code: "SYMLINK_REFUSED" });
});

it("isolates project-scoped activity from other projects", async () => {
	const agentDir = makeTempDir();
	const projA = join(agentDir, "proj-a");
	const projB = join(agentDir, "proj-b");
	await appendMemoryActivity(agentDir, {
		layer: "project",
		projectCwd: projA,
		sessionId: "sess-a",
		riskTier: "L1_AUTO",
		origin: "ask_user",
		action: "add",
		summary: "Project A secret",
	});
	await appendMemoryActivity(agentDir, {
		layer: "project",
		projectCwd: projB,
		sessionId: "sess-b",
		riskTier: "L1_AUTO",
		origin: "ask_user",
		action: "add",
		summary: "Project B rule",
	});
	await appendMemoryActivity(agentDir, {
		layer: "global",
		riskTier: "L1_AUTO",
		origin: "auto_chat",
		action: "add",
		summary: "Global style",
	});
	const listA = listMemoryActivity(agentDir, { projectCwd: projA });
	expect(listA.map((e) => e.summary)).toEqual(["Global style", "Project A secret"]);
	const listSessB = listMemoryActivity(agentDir, { sessionId: "sess-b" });
	expect(listSessB.map((e) => e.summary)).toEqual(["Project B rule"]);
});

it("undoes added files, restores archived files, and rejects concurrent edits with CONFLICT", async () => {
	const agentDir = makeTempDir();
	const memDir = join(agentDir, "pi-core", "memory");
	mkdirSync(memDir, { recursive: true });
	const newFile = "feedback_new.md";
	const oldFile = "feedback_old.md";
	writeFileSync(join(memDir, newFile), "---\nname: New\n---\nArial 8pt\n", "utf8");
	const arcRow = {
		v: 1,
		archiveId: "arc_1",
		originalFile: oldFile,
		originalContent: "---\nname: Old\n---\nHelvetica 10pt\n",
		replacedAt: new Date().toISOString(),
		reason: "superseded",
	};
	writeFileSync(join(memDir, ".archive.jsonl"), `${JSON.stringify(arcRow)}\n`, "utf8");
	const act = await appendMemoryActivity(agentDir, {
		layer: "global",
		riskTier: "L2_AUTO_ARCHIVE",
		origin: "ask_user",
		action: "supersede",
		summary: "Replaced old font preference",
		affectedFiles: [newFile],
		archiveIds: ["arc_1"],
		memoryDir: memDir,
	});
	const piCore = createMockPiCoreLib(agentDir);
	writeFileSync(join(memDir, newFile), "---\nname: New\n---\nUser edited manually\n", "utf8");
	await expect(
		undoMemoryActivity({ agentDir, activityId: act.activityId, piCore, resolveLayerDir: () => memDir }),
	).rejects.toThrow(MemoryActivityError);
	expect(existsSync(join(memDir, newFile))).toBe(true);
	writeFileSync(join(memDir, newFile), "---\nname: New\n---\nArial 8pt\n", "utf8");
	// Without piCore, archive restore must fail-closed with SERVICE_UNAVAILABLE
	await expect(
		undoMemoryActivity({ agentDir, activityId: act.activityId, resolveLayerDir: () => memDir }),
	).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
	expect(existsSync(join(memDir, newFile))).toBe(true);
	const undone = await undoMemoryActivity({
		agentDir,
		activityId: act.activityId,
		piCore,
		resolveLayerDir: () => memDir,
	});
	expect(undone).toEqual({ undone: true, restoredFiles: [oldFile], removedFiles: [newFile] });
	expect(existsSync(join(memDir, newFile))).toBe(false);
	expect(readFileSync(join(memDir, oldFile), "utf8")).toContain("Helvetica 10pt");
	expect(
		await undoMemoryActivity({ agentDir, activityId: act.activityId, piCore, resolveLayerDir: () => memDir }),
	).toEqual({
		undone: true,
		restoredFiles: [],
		removedFiles: [],
	});
});

it("keeps undo atomic on archive CONFLICT without deleting newly created files", async () => {
	const agentDir = makeTempDir();
	const memDir = join(agentDir, "pi-core", "memory");
	mkdirSync(memDir, { recursive: true });
	const newFile = "feedback_atomic_new.md";
	const oldFile = "feedback_atomic_old.md";
	writeFileSync(join(memDir, newFile), "---\nname: New\n---\nFresh\n", "utf8");
	writeFileSync(join(memDir, oldFile), "---\nname: Old\n---\nUser rewrote this\n", "utf8");
	writeFileSync(
		join(memDir, ".archive.jsonl"),
		`${JSON.stringify({
			v: 1,
			archiveId: "arc_conflict",
			originalFile: oldFile,
			originalContent: "---\nname: Old\n---\nOriginal archived\n",
			replacedAt: new Date().toISOString(),
			reason: "superseded",
		})}\n`,
		"utf8",
	);
	const act = await appendMemoryActivity(agentDir, {
		layer: "global",
		riskTier: "L2_AUTO_ARCHIVE",
		origin: "ask_user",
		action: "supersede",
		summary: "Supersede with conflict",
		affectedFiles: [newFile],
		archiveIds: ["arc_conflict"],
		memoryDir: memDir,
	});
	const piCore = createMockPiCoreLib(agentDir);
	await expect(
		undoMemoryActivity({ agentDir, activityId: act.activityId, piCore, resolveLayerDir: () => memDir }),
	).rejects.toMatchObject({ code: "CONFLICT" });
	expect(existsSync(join(memDir, newFile))).toBe(true);
});

it("refuses locked files and reserved archive filenames on undo", async () => {
	const agentDir = makeTempDir();
	const memDir = join(agentDir, "pi-core", "memory");
	mkdirSync(memDir, { recursive: true });
	const lockedFile = "feedback_locked.md";
	writeFileSync(join(memDir, lockedFile), "---\nname: Locked\nlocked: true\n---\nPinned\n", "utf8");
	writeFileSync(
		join(memDir, ".archive.jsonl"),
		`${JSON.stringify({
			v: 1,
			archiveId: "arc_reserved",
			originalFile: "core-profile.md",
			originalContent: "evil overwrite",
			replacedAt: new Date().toISOString(),
			reason: "superseded",
		})}\n`,
		"utf8",
	);
	const lockedAct = await appendMemoryActivity(agentDir, {
		layer: "global",
		riskTier: "L1_AUTO",
		origin: "auto_chat",
		action: "add",
		summary: "Locked file",
		affectedFiles: [lockedFile],
		memoryDir: memDir,
	});
	await expect(
		undoMemoryActivity({ agentDir, activityId: lockedAct.activityId, resolveLayerDir: () => memDir }),
	).rejects.toMatchObject({ code: "CONFLICT" });
	expect(existsSync(join(memDir, lockedFile))).toBe(true);

	const badAct = await appendMemoryActivity(agentDir, {
		layer: "global",
		riskTier: "L2_AUTO_ARCHIVE",
		origin: "auto_chat",
		action: "archive",
		summary: "Bad archive target",
		archiveIds: ["arc_reserved"],
		memoryDir: memDir,
	});
	const piCore = createMockPiCoreLib(agentDir);
	await expect(
		undoMemoryActivity({ agentDir, activityId: badAct.activityId, piCore, resolveLayerDir: () => memDir }),
	).rejects.toMatchObject({ code: "INVALID_ARGS" });
});

it("R2-NEW-P0: supports CJK Layer 1 filenames on undoActivity (delete + external edit CONFLICT) while rejecting traversal/BiDi", async () => {
	const agentDir = makeTempDir();
	const memDir = join(agentDir, "pi-core", "memory");
	mkdirSync(memDir, { recursive: true });
	const cjkFile = "feedback_昆虫线粒体过滤新规则.md";
	const orig = "---\nname: 昆虫线粒体过滤新规则\ntype: feedback\n---\n过滤阈值 < 5%\n";
	writeFileSync(join(memDir, cjkFile), orig, "utf8");
	const act = await appendMemoryActivity(agentDir, {
		layer: "global",
		riskTier: "L1_AUTO",
		origin: "auto_chat",
		action: "add",
		summary: "新增中文规则",
		targetId: `file:global:${cjkFile}`,
		affectedFiles: [cjkFile],
		memoryDir: memDir,
	});
	// External modification must trigger CONFLICT and preserve the file
	writeFileSync(join(memDir, cjkFile), `${orig}用户手动补充\n`, "utf8");
	const piCore = createMockPiCoreLib(agentDir);
	await expect(
		undoMemoryActivity({ agentDir, activityId: act.activityId, piCore, resolveLayerDir: () => memDir }),
	).rejects.toMatchObject({ code: "CONFLICT" });
	expect(existsSync(join(memDir, cjkFile))).toBe(true);

	// Restoring original content allows clean undo deletion
	writeFileSync(join(memDir, cjkFile), orig, "utf8");
	const undone = await undoMemoryActivity({
		agentDir,
		activityId: act.activityId,
		resolveLayerDir: () => memDir,
	});
	expect(undone).toEqual({ undone: true, restoredFiles: [], removedFiles: [cjkFile] });
	expect(existsSync(join(memDir, cjkFile))).toBe(false);

	const { isSafeMemoryEntryFile } = await import("./memory-fallback-fs");
	expect(isSafeMemoryEntryFile(cjkFile)).toBe(true);
	for (const unsafe of [
		"../evil.md",
		"sub/a.md",
		".hidden.md",
		"bad\u202E.md",
		"core-profile.md",
		"MEMORY.md",
	]) {
		expect(isSafeMemoryEntryFile(unsafe)).toBe(false);
	}
});
