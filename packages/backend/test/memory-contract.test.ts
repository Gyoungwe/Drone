import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MEMORY_ERROR_CODES, MemoryContract } from "@drone/shared";
import { Check } from "typebox/value";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
	PiCoreEntry,
	PiCoreLibrary,
	PiCoreLocation,
	PiCoreRevision,
	PiCoreSource,
} from "../src/extensions/pi-core-library";
import { GLOBAL_PROJECT_ID, USER_AUTHOR } from "../src/memory/author";
import { MemoryLedger } from "../src/memory/ledger";
import { MemoryStore } from "../src/memory/store";
import { clearProjectMemory } from "../src/memory/undo";
import { memoryDir } from "../src/project/project-memory";
import { canonicalProjectId } from "../src/project-id";
import { createMemoryUserPort } from "../src/services/memory-user-port";

// The memory bar: file entries go through pi-core's library (a fake here, keyed per layer),
// observations stay in the host store with its revision records.

const roots: string[] = [];
const stores: MemoryStore[] = [];
afterEach(() => {
	for (const store of stores.splice(0)) store.close();
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
	vi.restoreAllMocks();
});

/** In-memory pi-core library: one entry map and one history per layer location. */
function fakePiCore(): { loader: PiCoreSource; calls: string[] } {
	const layers = new Map<string, { entries: Map<string, PiCoreEntry>; history: PiCoreRevision[] }>();
	const calls: string[] = [];
	let next = 0;
	const at = (location: PiCoreLocation) => {
		const key = `${location.layer}:${location.projectPath ?? ""}`;
		const layer = layers.get(key) ?? {
			entries: new Map<string, PiCoreEntry>(),
			history: [] as PiCoreRevision[],
		};
		layers.set(key, layer);
		return layer;
	};
	const record = (location: PiCoreLocation, action: string, file: string, before: string | null = null) => {
		next += 1;
		at(location).history.push({
			id: next,
			at: new Date(next * 1000).toISOString(),
			actor: USER_AUTHOR,
			action,
			file,
			before,
			afterHash: null,
		});
		return { revisionId: next, file, hash: null };
	};
	const lib: PiCoreLibrary = {
		listMemories: (location) => ({ entries: [...at(location).entries.values()] }),
		saveMemoryAsUser: (location, input) => {
			calls.push(`save:${location.layer}`);
			const file = input.file ?? `${input.type}_${at(location).entries.size}.md`;
			const before = at(location).entries.get(file)?.body ?? null;
			at(location).entries.set(file, {
				file,
				name: input.name,
				description: input.description ?? "",
				type: input.type,
				body: input.body,
				author: USER_AUTHOR,
				claim: input.claim ?? null,
				externallyModified: false,
				hash: "h",
			});
			return record(location, "save", file, before);
		},
		forgetMemoryAsUser: (location, file) =>
			at(location).entries.delete(file) ? record(location, "forget", file) : null,
		undoMemoryRevision: (location, revisionId) => {
			calls.push(`undo:${location.layer}:${revisionId}`);
			return record(location, "undo", "x");
		},
		memoryHistory: (location) => ({ revisions: at(location).history }),
	};
	return { loader: { lib: async () => lib }, calls };
}

function world() {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "drone-mem-contract-")));
	roots.push(root);
	const project = join(root, "project");
	mkdirSync(project);
	const store = new MemoryStore(join(root, "agent", "memory", "memory.db"));
	stores.push(store);
	const ledger = new MemoryLedger(store);
	const piCore = fakePiCore();
	return { project, store, ledger, calls: piCore.calls, port: createMemoryUserPort(ledger, piCore.loader) };
}

/** 改动记录分页：本项目与全局层，新的在前（测试读宿主观察记录用）。 */
const revisionPage = (ledger: MemoryLedger, project: string) =>
	ledger.revisions.page([GLOBAL_PROJECT_ID, canonicalProjectId(project)], 0, 50);

const result = (method: keyof typeof MemoryContract.methods) => MemoryContract.methods[method].result;
const fileInput = (title: string) =>
	({ layer: "project", kind: "file", title, body: "b", claim: "fact" }) as const;

describe("memory bar port", () => {
	it("writes file entries through pi-core and notes through the host store", async () => {
		const { project, port, calls, ledger } = world();
		const file = await port.create(project, fileInput("批次效应"));
		const note = await port.create(project, { ...fileInput("S5 剔除"), kind: "note" });
		expect(calls).toEqual(["save:project"]);
		expect(file.ref).toMatchObject({ kind: "file", layer: "project" });
		expect(note.ref).toMatchObject({ kind: "observation" });
		expect(existsSync(memoryDir(project))).toBe(false);
		const entries = await port.entries(project);
		expect(Check(result("entries"), entries)).toBe(true);
		expect(entries.project?.map((entry) => entry.title).sort()).toEqual(["S5 剔除", "批次效应"]);
	});

	it("edits keep the other fields, records times and user edits from pi-core's history", async () => {
		const { project, port } = world();
		const { ref } = await port.create(project, fileInput("引用格式"));
		const edited = await port.edit(project, ref, { body: "改过" });
		expect(Check(result("edit"), edited)).toBe(true);
		const [entry] = (await port.entries(project)).project ?? [];
		expect(entry).toMatchObject({ title: "引用格式", body: "改过", claim: "fact", userEdited: true });
		expect(entry?.createdAt).toBe(1000);
		expect(entry?.updatedAt).toBe(2000);
	});

	it("delete returns a revision id and undo routes it to the right ledger", async () => {
		const { project, port, calls } = world();
		const file = await port.create(project, fileInput("批次效应"));
		const note = await port.create(project, { ...fileInput("S5 剔除"), kind: "note" });
		const removedFile = await port.delete(project, file.ref);
		expect(Check(result("delete"), removedFile)).toBe(true);
		await port.undo(project, { kind: "file", layer: "project", revisionId: removedFile.revisionId ?? 0 });
		expect(calls.at(-1)).toBe(`undo:project:${removedFile.revisionId}`);
		const removedNote = await port.delete(project, note.ref);
		const undone = await port.undo(project, { kind: "observation", revisionId: removedNote.revisionId ?? 0 });
		expect(Check(result("undo"), undone)).toBe(true);
		expect((await port.entries(project)).project?.map((entry) => entry.title)).toEqual(["S5 剔除"]);
		expect(await port.delete(project, { layer: "project", kind: "file", file: "feedback_none.md" })).toEqual({
			removed: false,
		});
	});

	it("has no project layer without a project", async () => {
		const { port } = world();
		const entries = await port.entries(null);
		expect(entries).toMatchObject({ projectAvailable: false, project: null, global: [] });
		await expect(port.create(null, fileInput("x"))).rejects.toThrow(/no project memory layer/);
	});
});

describe("host observation revisions carry a title snapshot", () => {
	it("records create, delete and clear with titles; clear has none", () => {
		const { project, ledger } = world();
		const id = ledger.addObservation(USER_AUTHOR, "project", project, {
			title: "一条随手记录",
			body: "b",
			sessionId: "s",
		});
		ledger.deleteObservation(USER_AUTHOR, "project", project, id ?? 0);
		ledger.addObservation(USER_AUTHOR, "project", project, { title: "再记一条", body: "b", sessionId: "s" });
		clearProjectMemory(ledger, USER_AUTHOR, project, true);
		const page = revisionPage(ledger, project);
		expect(page.items.map((item) => [item.action, item.title])).toEqual([
			["clear", null],
			["create", "再记一条"],
			["delete", "一条随手记录"],
			["create", "一条随手记录"],
		]);
	});
});

describe("memory error codes are shared constants with unchanged texts", () => {
	it("keeps every code's text and uses it as the error prefix", async () => {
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
		await expect(port.undo(project, { kind: "observation", revisionId: 999 })).rejects.toThrow(
			"memory-revision-not-found: 999",
		);
		expect(() => clearProjectMemory(ledger, USER_AUTHOR, project, undefined)).toThrow(
			"memory-clear-needs-confirm: pass confirm: true to clear.",
		);
		expect(() => ledger.dirFor("project", null)).toThrow(
			"project-layer-unavailable: no project is open; use the global layer.",
		);
	});
});
