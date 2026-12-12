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
import { USER_AUTHOR } from "../src/memory/author";
import { createMemoryUserPort } from "../src/services/memory-user-port";

// The memory bar: file entries go through pi-core's library (a fake here, keyed per layer),

const roots: string[] = [];
afterEach(() => {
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
		projectMemoryCount: () => 0,
		copyProjectMemories: () => 0,
		findMemoriesBySource: (loc) => ({ v: 1, layer: loc.layer, matches: [] }),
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
	const piCore = fakePiCore();
	return { project, calls: piCore.calls, port: createMemoryUserPort(piCore.loader) };
}

const result = (method: keyof typeof MemoryContract.methods) => MemoryContract.methods[method].result;
const fileInput = (title: string) =>
	({ layer: "project", kind: "file", title, body: "b", claim: "fact" }) as const;

describe("memory bar port", () => {
	it("writes file entries through pi-core and notes through pi-core", async () => {
		const { project, port, calls } = world();
		const file = await port.create(project, fileInput("批次效应"));
		const note = await port.create(project, { ...fileInput("S5 剔除"), kind: "note" });
		expect(calls).toEqual(["save:project", "save:project"]);
		expect(file.ref).toMatchObject({ kind: "file", layer: "project" });
		expect(note.ref).toMatchObject({ kind: "file" });
		expect(existsSync(join(project, ".pi", "memory"))).toBe(false);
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
		await port.undo(project, { kind: "file", layer: "project", revisionId: removedNote.revisionId ?? 0 });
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
	});
});
