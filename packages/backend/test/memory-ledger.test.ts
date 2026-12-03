import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GLOBAL_PROJECT_ID, USER_AUTHOR } from "../src/memory/author";
import { MemoryLedger } from "../src/memory/ledger";
import { BEFORE_TOO_LARGE, CLEAR_NOT_UNDOABLE, DEFAULT_REVISION_LIMITS } from "../src/memory/revisions";
import { MemoryStore } from "../src/memory/store";
import { clearProjectMemory, undoRevision } from "../src/memory/undo";
import { memoryDir, removeMemoryEntry } from "../src/project/project-memory";
import { canonicalProjectId } from "../src/project-id";

// T661 acceptance 3 (storage layer), 4 (revisions and undo) and 5 (changed outside Drone).

/** 改动记录分页：本项目与全局层，新的在前（测试读宿主观察记录用）。 */
const revisionPage = (ledger: MemoryLedger, project: string) =>
	ledger.revisions.page([GLOBAL_PROJECT_ID, canonicalProjectId(project)], 0, 50);

const A = "bot:analysis";
const B = "bot:literature";
const roots: string[] = [];
const stores: MemoryStore[] = [];
afterEach(() => {
	for (const store of stores.splice(0)) store.close();
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
	vi.restoreAllMocks();
});

function world(limits = DEFAULT_REVISION_LIMITS) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "drone-mem-ledger-")));
	roots.push(root);
	const project = join(root, "project");
	mkdirSync(project);
	const store = new MemoryStore(join(root, "agent", "memory", "memory.db"));
	stores.push(store);
	const ledger = new MemoryLedger(store, limits);
	return {
		root,
		project,
		store,
		ledger,
		pid: canonicalProjectId(project),
	};
}

const entry = (name: string, body = "body") => ({ name, description: name, type: "feedback" as const, body });
const note = (title: string) => ({ title, body: "b", claim: "fact" as const, sessionId: "s" });

describe("only the author (or the user) changes an entry, also when the tools are bypassed", () => {
	it("refuses another bot's file and observation at the storage layer; the user may change anything", () => {
		const { project, store, ledger, pid } = world();
		const { file } = ledger.saveFile(B, "project", project, entry("批次效应"));
		expect(() => ledger.removeFile(A, "project", project, file)).toThrow(/memory-not-yours/);
		expect(() => removeMemoryEntry(memoryDir(project), file, A)).toThrow(/memory-not-yours/);
		expect(() => ledger.editFile(A, "project", project, file, { body: "x" })).toThrow(/memory-not-yours/);
		const id = ledger.addObservation(B, "project", project, note("S5 剔除")) ?? 0;
		expect(() => store.remove(pid, id, A)).toThrow(/memory-not-yours/);
		store.add({ projectId: pid, sessionId: "s", sourceKey: "c1", kind: "command", title: "ls", body: "" });
		const system = store.list(pid).find((hit) => hit.author === "system");
		expect(system).toBeDefined();
		expect(() => ledger.removeObservation(A, "project", project, system?.id ?? 0)).toThrow(
			/memory-not-yours/,
		);
		expect(ledger.editFile("user", "project", project, file, { body: "用户改的" })).toHaveProperty(
			"revisionId",
		);
		expect(ledger.removeObservation("user", "project", project, system?.id ?? 0)).toBe(true);
		expect(ledger.removeObservation("user", "project", project, id)).toBe(true);
		expect(ledger.removeFile("user", "project", project, file)).toBe(true);
	});

	it("never overwrites someone else's same-name file; updates the author's own", () => {
		const { project, ledger } = world();
		const theirs = ledger.saveFile(B, "project", project, entry("引用格式", "B 的原文"));
		const bytes = readFileSync(join(memoryDir(project), theirs.file), "utf8");
		const mine = ledger.saveFile(A, "project", project, entry("引用格式", "A 的版本"));
		expect(mine.renamed).toBe(true);
		expect(mine.file).not.toBe(theirs.file);
		expect(readFileSync(join(memoryDir(project), theirs.file), "utf8")).toBe(bytes);
		const update = ledger.saveFile(A, "project", project, entry("引用格式", "A 的新版本"));
		expect(update).toMatchObject({ file: "feedback_引用格式-2.md", renamed: true });
		expect(mine.file).toBe("feedback_引用格式-2.md");
		expect(readFileSync(join(memoryDir(project), mine.file), "utf8")).toContain("A 的新版本");
		expect(readFileSync(join(memoryDir(project), theirs.file), "utf8")).toBe(bytes);
	});
});

describe("revisions and undo", () => {
	it("records create, edit and delete; undo restores the deleted entry with the same content hash", () => {
		const { project, store, ledger, pid } = world();
		const saved = ledger.saveFile(A, "project", project, entry("对照组"));
		ledger.saveFile(A, "project", project, entry("对照组", "第二版"));
		const id = ledger.addObservation(A, "project", project, note("S5")) ?? 0;
		const hashBefore = store.database
			.prepare("SELECT content_hash AS h FROM mem_observations WHERE id = ?")
			.get(id) as { h: string };
		ledger.removeObservation(A, "project", project, id);
		const fileBefore = readFileSync(join(memoryDir(project), saved.file), "utf8");
		ledger.removeFile(A, "project", project, saved.file);
		const page = revisionPage(ledger, project);
		expect(page.items.map((row) => `${row.action}:${row.entryKind}`)).toEqual([
			"delete:file",
			"delete:observation",
			"create:observation",
			"edit:file",
			"create:file",
		]);
		const [deleteFile, deleteObs] = page.items;
		undoRevision(ledger, "user", project, deleteObs?.id ?? 0);
		const restored = store.find(pid, id);
		expect(restored?.title).toBe("S5");
		const hashAfter = store.database
			.prepare("SELECT content_hash AS h FROM mem_observations WHERE id = ?")
			.get(id) as { h: string };
		expect(hashAfter.h).toBe(hashBefore.h);
		expect(store.search(pid, "S5").map((hit) => hit.id)).toContain(id);
		const undo = undoRevision(ledger, "user", project, deleteFile?.id ?? 0);
		expect(readFileSync(join(memoryDir(project), saved.file), "utf8")).toBe(fileBefore);
		expect(ledger.listFiles("project", project)[0]?.externallyModified).toBe(false);
		const undoRow = ledger.revisions.get(undo.revisionId ?? 0);
		expect(undoRow).toMatchObject({ action: "undo", undoOf: deleteFile?.id, actor: "user" });
		expect(() => undoRevision(ledger, "user", project, deleteFile?.id ?? 0)).toThrow(/memory-changed-since/);
	});

	it("undo of an edit brings back the old content; bots cannot undo", () => {
		const { project, ledger } = world();
		const { file } = ledger.saveFile(B, "project", project, entry("批次效应", "批次效应不显著"));
		const edit = ledger.editFile("user", "project", project, file, { body: "是否显著还需复核" });
		expect(() => undoRevision(ledger, A, project, edit.revisionId ?? 0)).toThrow(/user-only/);
		undoRevision(ledger, "user", project, edit.revisionId ?? 0);
		expect(ledger.listFiles("project", project)[0]?.body).toBe("批次效应不显著");
	});
});

describe("revision limits and failures", () => {
	it("marks over-long before-content as not undoable with a reason and refuses to undo it", () => {
		const { project, ledger } = world({ ...DEFAULT_REVISION_LIMITS, maxBeforeBytes: 64 });
		const { file } = ledger.saveFile(A, "project", project, entry("大", "x".repeat(200)));
		ledger.saveFile(A, "project", project, entry("大", "short"));
		const [edit] = revisionPage(ledger, project).items;
		expect(edit).toMatchObject({ action: "edit", undoable: false, reason: BEFORE_TOO_LARGE, before: null });
		expect(() => undoRevision(ledger, "user", project, edit?.id ?? 0)).toThrow(
			/memory-not-undoable: before-too-large/,
		);
		expect(file).toBe("feedback_大.md");
	});

	it("evicts the oldest records beyond the cap", () => {
		const { project, ledger } = world({ ...DEFAULT_REVISION_LIMITS, maxRows: 3 });
		for (let i = 0; i < 5; i++) ledger.saveFile(A, "project", project, entry(`n${i}`));
		const page = revisionPage(ledger, project);
		expect(page.total).toBe(3);
		expect(page.items.map((row) => row.entryRef)).toEqual([
			"feedback_n4.md",
			"feedback_n3.md",
			"feedback_n2.md",
		]);
		const bytes = new MemoryLedger(world().store, { ...DEFAULT_REVISION_LIMITS, maxTotalBytes: 10 });
		expect(bytes.revisions.limits.maxTotalBytes).toBe(10);
	});

	it("keeps the change when writing the revision fails", () => {
		const { project, ledger } = world();
		vi.spyOn(ledger.revisions, "insertRow").mockImplementation(() => {
			throw new Error("disk full");
		});
		const saved = ledger.saveFile(A, "project", project, entry("仍然写入"));
		expect(saved.revisionId).toBeUndefined();
		expect(ledger.listFiles("project", project).map((item) => item.file)).toEqual([saved.file]);
		expect(ledger.removeFile(A, "project", project, saved.file)).toBe(true);
	});

	it("clear needs confirm, leaves one summary record and cannot be undone", () => {
		const { project, store, ledger, pid } = world();
		ledger.addObservation(A, "project", project, note("one"));
		ledger.addObservation(A, "project", project, note("two"));
		expect(() => clearProjectMemory(ledger, "user", project, undefined)).toThrow(/needs-confirm/);
		expect(() => clearProjectMemory(ledger, A, project, true)).toThrow(/user-only/);
		const cleared = clearProjectMemory(ledger, "user", project, true);
		expect(cleared.cleared).toBe(2);
		expect(store.status(pid).count).toBe(0);
		const summary = ledger.revisions.get(cleared.revisionId ?? 0);
		expect(summary).toMatchObject({
			action: "clear",
			actor: "user",
			undoable: false,
			reason: CLEAR_NOT_UNDOABLE,
		});
		expect(JSON.parse(summary?.summary ?? "{}")).toEqual({ cleared: 2 });
		expect(() => undoRevision(ledger, "user", project, cleared.revisionId ?? 0)).toThrow(
			/clear-not-undoable/,
		);
	});
});

describe("changes made outside Drone are detected, not prevented", () => {
	it("flags an edited body, an edited author header and a row changed with sqlite; clears after an interface edit", () => {
		const { project, store, ledger, pid } = world();
		const body = ledger.saveFile(A, "project", project, entry("正文"));
		const head = ledger.saveFile(B, "project", project, entry("作者"));
		const id = ledger.addObservation(A, "project", project, note("库里的")) ?? 0;
		const dir = memoryDir(project);
		const bodyPath = join(dir, body.file);
		writeFileSync(bodyPath, readFileSync(bodyPath, "utf8").replace("body", "偷偷改了"));
		const headPath = join(dir, head.file);
		writeFileSync(headPath, readFileSync(headPath, "utf8").replace(`author: ${B}`, `author: ${A}`));
		store.database.prepare("UPDATE mem_observations SET body = 'sqlite 改的' WHERE id = ?").run(id);
		const forged = join(dir, "feedback_forged.md");
		writeFileSync(forged, `---\nname: forged\ndescription: x\ntype: feedback\nauthor: ${A}\n---\n\nx\n`);
		const flags = Object.fromEntries(
			ledger.listFiles("project", project).map((item) => [item.file, item.externallyModified]),
		);
		expect(flags).toEqual({ [body.file]: true, [head.file]: true, "feedback_forged.md": true });
		expect(store.find(pid, id)?.externallyModified).toBe(true);
		expect(store.search(pid, "库里的").find((hit) => hit.id === id)?.externallyModified).toBe(true);
		const listed = ledger.entries("project", project);
		expect(listed.observations.filter((item) => item.externallyModified)).toHaveLength(1);
		expect(() => ledger.removeFile(A, "project", project, head.file)).toThrow(/outside Drone/);
		// Nulling the stored hash while claiming another author is not an early record either (review).
		const nulled = ledger.addObservation(A, "project", project, note("摘要清空")) ?? 0;
		store.database
			.prepare("UPDATE mem_observations SET author = ?, content_hash = NULL WHERE id = ?")
			.run(B, nulled);
		expect(store.find(pid, nulled)?.externallyModified).toBe(true);
		expect(() => ledger.removeObservation(B, "project", project, nulled)).toThrow(/outside Drone/);
		ledger.editFile(USER_AUTHOR, "project", project, body.file, { body: "用户确认后的正文" });
		ledger.editObservation(USER_AUTHOR, "project", project, id, { body: "用户确认" });
		expect(
			ledger.listFiles("project", project).find((item) => item.file === body.file)?.externallyModified,
		).toBe(false);
		expect(store.find(pid, id)?.externallyModified).toBe(false);
		expect(ledger.revisions.userEdited(pid).has(`file:${body.file}`)).toBe(true);
	});
});
