import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MEMORY_ERROR_CODES, MemoryContract } from "@drone/shared";
import { Check } from "typebox/value";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MemoryLedger } from "../src/memory/ledger";
import { MemoryStore } from "../src/memory/store";
import { memoryDir } from "../src/project/project-memory";
import { createMemoryUserPort } from "../src/services/memory-user-port";

// T669 block 3: additions to the memory page contract (delete gives a revision id, file entries
// carry times, revisions carry a title snapshot, error codes come from shared constants).

const roots: string[] = [];
const stores: MemoryStore[] = [];
afterEach(() => {
	for (const store of stores.splice(0)) store.close();
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
	vi.restoreAllMocks();
});

/** A store over a temp dir; `before` runs on the raw database before the ledger opens it. */
function world(before?: (store: MemoryStore) => void) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "drone-mem-contract-")));
	roots.push(root);
	const project = join(root, "project");
	mkdirSync(project);
	const store = new MemoryStore(join(root, "agent", "memory", "memory.db"));
	stores.push(store);
	before?.(store);
	const ledger = new MemoryLedger(store);
	return { project, store, ledger, port: createMemoryUserPort(ledger) };
}

const result = (method: keyof typeof MemoryContract.methods) => MemoryContract.methods[method].result;
const fileInput = (title: string) =>
	({ layer: "project", kind: "file", title, body: "b", claim: "fact" }) as const;

describe("memory contract additions match the implementation", () => {
	it("delete returns the revision id that undo accepts, for files and observations", () => {
		const { project, port } = world();
		const file = port.create(project, fileInput("批次效应"));
		const note = port.create(project, { ...fileInput("S5 剔除"), kind: "note" });
		for (const { ref } of [file, note]) {
			const removed = port.delete(project, ref);
			expect(Check(result("delete"), removed)).toBe(true);
			expect(removed.removed).toBe(true);
			expect(removed.revisionId).toBe(port.revisions(project, {}).items[0]?.id);
			const undone = port.undo(project, removed.revisionId ?? 0);
			expect(Check(result("undo"), undone)).toBe(true);
		}
		expect(
			port
				.entries(project)
				.project?.map((entry) => entry.title)
				.sort(),
		).toEqual(["S5 剔除", "批次效应"]);
		const missing = port.delete(project, { layer: "project", kind: "file", file: "feedback_none.md" });
		expect(missing).toEqual({ removed: false });
		expect(Check(result("delete"), missing)).toBe(true);
	});

	it("file entries carry created and updated times from the revisions; none when there is no record", () => {
		const { project, port } = world();
		const clock = vi.spyOn(Date, "now").mockReturnValue(1_000);
		const { ref } = port.create(project, fileInput("引用格式"));
		clock.mockReturnValue(2_000);
		port.edit(project, ref, { body: "改过" });
		writeFileSync(
			join(memoryDir(project), "reference_outside.md"),
			"---\nname: outside\ndescription: d\ntype: reference\n---\n\nwritten by hand\n",
		);
		const entries = port.entries(project);
		expect(Check(result("entries"), entries)).toBe(true);
		const byTitle = new Map((entries.project ?? []).map((entry) => [entry.title, entry]));
		expect(byTitle.get("引用格式")).toMatchObject({ createdAt: 1_000, updatedAt: 2_000 });
		expect(byTitle.get("outside")).not.toHaveProperty("createdAt");
		expect(byTitle.get("outside")).not.toHaveProperty("updatedAt");
	});
});

describe("revisions carry a title snapshot", () => {
	it("revisions carry a title snapshot; clear and older rows have none", () => {
		const { project, port, store } = world();
		const file = port.create(project, fileInput("旧标题"));
		port.edit(project, file.ref, { title: "新标题" });
		port.delete(project, file.ref);
		port.create(project, { ...fileInput("一条随手记录"), kind: "note" });
		port.clearProject(project, { confirm: true });
		store.database.prepare("UPDATE mem_revisions SET title = NULL WHERE id = 1").run();
		const page = port.revisions(project, {});
		expect(Check(result("revisions"), page)).toBe(true);
		expect(page.items.map((item) => [item.action, item.title])).toEqual([
			["clear", null],
			["create", "一条随手记录"],
			["delete", "新标题"],
			["edit", "新标题"],
			["create", null],
		]);
	});

	it("adds the title column to a revisions table written before it existed, without touching old rows", () => {
		const { project, port } = world((store) => {
			store.database.exec(`CREATE TABLE mem_revisions (id INTEGER PRIMARY KEY, layer TEXT NOT NULL,
				project_id TEXT NOT NULL, entry_kind TEXT NOT NULL, entry_ref TEXT NOT NULL, actor TEXT,
				action TEXT NOT NULL, before TEXT, before_hash TEXT, after_hash TEXT, size INTEGER NOT NULL DEFAULT 0,
				undoable INTEGER NOT NULL, reason TEXT, summary TEXT, undo_of INTEGER, at INTEGER NOT NULL)`);
			store.database
				.prepare(
					"INSERT INTO mem_revisions (layer, project_id, entry_kind, entry_ref, actor, action, undoable, at) VALUES ('global', '@global', 'file', 'feedback_old.md', 'user', 'delete', 1, 5)",
				)
				.run();
		});
		port.create(project, fileInput("之后的"));
		const page = port.revisions(project, {});
		expect(Check(result("revisions"), page)).toBe(true);
		expect(page.items.map((item) => item.title)).toEqual(["之后的", null]);
		expect(page.items[1]).toMatchObject({ entryRef: "feedback_old.md", at: 5 });
	});
});

describe("memory error codes are shared constants with unchanged texts", () => {
	it("keeps every code's text and uses it as the error prefix", () => {
		expect(MEMORY_ERROR_CODES).toEqual({
			notYours: "memory-not-yours",
			undoUserOnly: "memory-undo-user-only",
			revisionNotFound: "memory-revision-not-found",
			notUndoable: "memory-not-undoable",
			changedSince: "memory-changed-since",
			clearUserOnly: "memory-clear-user-only",
			clearNeedsConfirm: "memory-clear-needs-confirm",
			projectLayerUnavailable: "project-layer-unavailable",
			globalLayerUnavailable: "global-layer-unavailable",
		});
		const { project, port, ledger } = world();
		const { ref } = port.create(project, fileInput("x"));
		const id = port.edit(project, ref, { body: "y" }).revisionId ?? 0;
		port.edit(project, ref, { body: "z" });
		expect(() => port.undo(project, id)).toThrow(
			"memory-changed-since: the entry changed after this revision; undo the later change first.",
		);
		expect(() => port.undo(project, 999)).toThrow("memory-revision-not-found: 999");
		expect(() => port.clearProject(project, {} as { confirm: true })).toThrow(
			"memory-clear-needs-confirm: pass confirm: true to clear.",
		);
		expect(() => ledger.removeFile("bot:a", "project", project, ref.kind === "file" ? ref.file : "")).toThrow(
			/^memory-not-yours: /,
		);
		expect(() => ledger.dirFor("project", null)).toThrow(
			"project-layer-unavailable: no project is open; use the global layer.",
		);
	});
});
