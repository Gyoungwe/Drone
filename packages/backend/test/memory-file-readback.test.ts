import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { PiCoreLibrary, PiCoreLocation, PiCoreSource } from "../src/extensions/pi-core-library";
import { MemoryLedger } from "../src/memory/ledger";
import { listMemories, memoryDir, writeMemory } from "../src/memory/project-memory";
import { MemoryStore } from "../src/memory/store";
import { createMemoryUserPort } from "../src/services/memory-user-port";

const roots: string[] = [];
const stores: MemoryStore[] = [];

afterEach(() => {
	for (const store of stores.splice(0)) store.close();
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function diskBackedPiCore(globalRoot: string): PiCoreSource {
	let rev = 0;
	const rootFor = (loc: PiCoreLocation) =>
		loc.layer === "project" && loc.projectPath ? loc.projectPath : globalRoot;
	const lib: PiCoreLibrary = {
		listMemories: (loc) => ({
			entries: listMemories(rootFor(loc)).map((item) => ({
				file: item.file,
				name: item.name,
				description: item.description,
				type: item.type,
				body: item.body,
				author: "user",
				claim: "judgment",
				legacy: false,
				externallyModified: false,
			})),
		}),
		saveMemoryAsUser: (loc, input) => {
			rev += 1;
			const file = writeMemory(rootFor(loc), {
				name: input.name,
				description: input.description,
				type: input.type,
				body: input.body,
			});
			return { revisionId: rev, file, hash: null };
		},
		forgetMemoryAsUser: () => null,
		memoryHistory: () => ({ revisions: [] }),
		undoMemoryRevision: () => ({ revisionId: 0, file: "", hash: null }),
		findMemoriesBySource: () => [],
	};
	return { lib: async () => lib };
}

describe("MemoryUserPort kind=file disk persistence & readback", () => {
	it("writes .pi/memory/*.md and MEMORY.md on disk and reads them back via entries()", async () => {
		const root = mkdtempSync(join(tmpdir(), "drone-mem-readback-"));
		roots.push(root);
		const projectDir = join(root, "project");
		const globalDir = join(root, "global");
		mkdirSync(projectDir, { recursive: true });
		mkdirSync(globalDir, { recursive: true });

		const store = new MemoryStore(join(root, "memory.db"));
		stores.push(store);
		const port = createMemoryUserPort(new MemoryLedger(store), diskBackedPiCore(globalDir));

		const createdProject = await port.create(projectDir, {
			layer: "project",
			kind: "file",
			type: "project",
			title: "DESeq2 默认参数",
			description: "差异分析统一使用 lfcShrink apeglm",
			body: "- 所有 RNA-seq 差异分析默认启用 lfcShrink(type='apeglm')",
			claim: "judgment",
			sources: [{ kind: "note", ref: "session:sess-1" }],
		});
		expect(createdProject.ref.kind).toBe("file");
		if (createdProject.ref.kind !== "file") throw new Error("expected file ref");

		const projectFile = join(memoryDir(projectDir), createdProject.ref.file);
		const projectIndex = join(memoryDir(projectDir), "MEMORY.md");
		expect(existsSync(projectFile)).toBe(true);
		expect(existsSync(projectIndex)).toBe(true);
		expect(readFileSync(projectFile, "utf8")).toContain("lfcShrink");
		expect(readFileSync(projectIndex, "utf8")).toContain("DESeq2 默认参数");

		const readback = await port.entries(projectDir);
		expect(readback.projectAvailable).toBe(true);
		expect(
			readback.project?.some((e) => e.ref.kind === "file" && e.ref.file === createdProject.ref.file),
		).toBe(true);

		const createdGlobal = await port.create(null, {
			layer: "global",
			kind: "file",
			type: "user",
			title: "图表导出规范",
			description: "统一 300 DPI PDF",
			body: "- 投稿图统一 Helvetica 7pt, 300 DPI PDF",
			claim: "judgment",
		});
		expect(createdGlobal.ref.kind).toBe("file");
		if (createdGlobal.ref.kind !== "file") throw new Error("expected file ref");

		const globalReadback = await port.entries(null);
		expect(
			globalReadback.global.some((e) => e.ref.kind === "file" && e.ref.file === createdGlobal.ref.file),
		).toBe(true);
	});
});
