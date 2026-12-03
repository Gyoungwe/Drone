import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GLOBAL_PROJECT_ID, USER_AUTHOR } from "../src/memory/author";
import { MemoryLedger } from "../src/memory/ledger";
import { BEFORE_TOO_LARGE, CLEAR_NOT_UNDOABLE, DEFAULT_REVISION_LIMITS } from "../src/memory/revisions";
import { MemoryStore } from "../src/memory/store";
import { clearProjectMemory, undoRevision } from "../src/memory/undo";
import { memoryDir } from "../src/project/project-memory";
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
	it("refuses another bot's observation at the storage layer; the user may change anything", () => {
		const { project, store, ledger, pid } = world();
		const id = ledger.addObservation(B, "project", project, note("S5 剔除")) ?? 0;
		expect(() => store.remove(pid, id, A)).toThrow(/memory-not-yours/);
		expect(() => ledger.editObservation(A, "project", project, id, { body: "x" })).toThrow(
			/memory-not-yours/,
		);
		store.add({ projectId: pid, sessionId: "s", sourceKey: "c1", kind: "command", title: "ls", body: "" });
		const system = store.list(pid).find((hit) => hit.author === "system");
		expect(system).toBeDefined();
		expect(() => ledger.removeObservation(A, "project", project, system?.id ?? 0)).toThrow(
			/memory-not-yours/,
		);
		expect(ledger.editObservation("user", "project", project, id, { body: "用户改的" })).toHaveProperty(
			"revisionId",
		);
		expect(ledger.removeObservation("user", "project", project, system?.id ?? 0)).toBe(true);
		expect(ledger.removeObservation("user", "project", project, id)).toBe(true);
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
	it("records create and delete; undo restores the deleted observation with the same content hash", () => {
		const { project, store, ledger, pid } = world();
		const id = ledger.addObservation(A, "project", project, note("S5")) ?? 0;
		const hashBefore = store.database
			.prepare("SELECT content_hash AS h FROM mem_observations WHERE id = ?")
			.get(id) as { h: string };
		ledger.removeObservation(A, "project", project, id);
		const page = revisionPage(ledger, project);
		expect(page.items.map((row) => `${row.action}:${row.entryKind}`)).toEqual([
			"delete:observation",
			"create:observation",
		]);
		const [deleteObs] = page.items;
		const undo = undoRevision(ledger, "user", project, deleteObs?.id ?? 0);
		expect(store.find(pid, id)?.title).toBe("S5");
		const hashAfter = store.database
			.prepare("SELECT content_hash AS h FROM mem_observations WHERE id = ?")
			.get(id) as { h: string };
		expect(hashAfter.h).toBe(hashBefore.h);
		expect(store.search(pid, "S5").map((hit) => hit.id)).toContain(id);
		expect(ledger.revisions.get(undo.revisionId ?? 0)).toMatchObject({
			action: "undo",
			undoOf: deleteObs?.id,
			actor: "user",
		});
		expect(() => undoRevision(ledger, "user", project, deleteObs?.id ?? 0)).toThrow(/memory-changed-since/);
	});

	it("undo of an edit brings back the old content; bots cannot undo; file revisions belong to pi-core", () => {
		const { project, store, ledger, pid } = world();
		const id = ledger.addObservation(B, "project", project, note("批次效应")) ?? 0;
		const edit = ledger.editObservation("user", "project", project, id, { body: "是否显著还需复核" });
		expect(() => undoRevision(ledger, A, project, edit.revisionId ?? 0)).toThrow(/user-only/);
		undoRevision(ledger, "user", project, edit.revisionId ?? 0);
		expect(store.find(pid, id)?.body).toBe("b");
		const saved = ledger.saveFile(A, "project", project, entry("对照组"));
		expect(() => undoRevision(ledger, "user", project, saved.revisionId ?? 0)).toThrow(/undone by pi-core/);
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
		const { project, store, ledger, pid } = world();
		vi.spyOn(ledger.revisions, "insertRow").mockImplementation(() => {
			throw new Error("disk full");
		});
		const id = ledger.addObservation(A, "project", project, note("仍然写入")) ?? 0;
		expect(store.find(pid, id)?.title).toBe("仍然写入");
		expect(ledger.removeObservation(A, "project", project, id)).toBe(true);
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
	it("flags a row changed with sqlite; clears after an interface edit", () => {
		const { project, store, ledger, pid } = world();
		const id = ledger.addObservation(A, "project", project, note("库里的")) ?? 0;
		store.database.prepare("UPDATE mem_observations SET body = 'sqlite 改的' WHERE id = ?").run(id);
		expect(store.find(pid, id)?.externallyModified).toBe(true);
		expect(store.search(pid, "库里的").find((hit) => hit.id === id)?.externallyModified).toBe(true);
		expect(ledger.observations("project", project).filter((item) => item.externallyModified)).toHaveLength(1);
		// Nulling the stored hash while claiming another author is not an early record either (review).
		const nulled = ledger.addObservation(A, "project", project, note("摘要清空")) ?? 0;
		store.database
			.prepare("UPDATE mem_observations SET author = ?, content_hash = NULL WHERE id = ?")
			.run(B, nulled);
		expect(store.find(pid, nulled)?.externallyModified).toBe(true);
		expect(() => ledger.removeObservation(B, "project", project, nulled)).toThrow(/outside Drone/);
		ledger.editObservation(USER_AUTHOR, "project", project, id, { body: "用户确认" });
		expect(store.find(pid, id)?.externallyModified).toBe(false);
		expect(ledger.revisions.userEdited(pid).has(`observation:${id}`)).toBe(true);
	});
});
