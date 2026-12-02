import type { MemoryEntries, UIMessage } from "@drone/shared";
import { describe, expect, it } from "vitest";
import { contextMemories, folderOf, instructionScope, outputFolders, uploadedImages } from "./pane-model";

describe("side pane model", () => {
	it("groups delivered files by folder relative to the project, newest folder first", () => {
		const files = [
			{ path: "/w/proj/outputs/v02_p0.png", title: "v02 p0" },
			{ path: "notes/summary.md", title: "小结" },
			{ path: "/w/proj/outputs/v02_p5.png", title: "v02 p5" },
			{ path: "README.md", title: "说明" },
		];
		expect(folderOf("/w/proj/outputs/a.png", "/w/proj/")).toBe("outputs");
		expect(folderOf("/elsewhere/a.png", "/w/proj")).toBe("/elsewhere");
		const folders = outputFolders(files, "/w/proj");
		expect(folders.map((f) => f.dir)).toEqual([".", "notes", "outputs"]);
		expect(folders[2]?.files.map((f) => [f.name, f.ext, f.image])).toEqual([
			["v02_p0", "PNG", true],
			["v02_p5", "PNG", true],
		]);
		expect(folders[1]?.files[0]).toMatchObject({ name: "summary", ext: "MD", image: false });
	});

	it("numbers the user's uploaded images in order and keeps only file memories, project first", () => {
		const user = (id: string, n: number): UIMessage => ({
			kind: "user",
			id,
			text: "",
			timestamp: 0,
			images: Array.from({ length: n }, () => ({ data: "AAAA", mimeType: "image/png" })),
		});
		const uploads = uploadedImages([user("u1", 1), user("u2", 2)]);
		expect(uploads.map((u) => [u.key, u.index])).toEqual([
			["u1:0", 1],
			["u2:0", 2],
			["u2:1", 3],
		]);
		expect(uploads[0]?.src).toBe("data:image/png;base64,AAAA");
		const entry = (title: string, kind: "file" | "observation", layer: "project" | "global") =>
			({ title, kind, layer }) as MemoryEntries["global"][number];
		const memory = {
			projectAvailable: true,
			project: [entry("p-file", "file", "project"), entry("p-obs", "observation", "project")],
			global: [entry("g-file", "file", "global")],
		};
		expect(contextMemories(memory).map((m) => m.title)).toEqual(["p-file", "g-file"]);
		expect(contextMemories(null)).toEqual([]);
	});

	it("tells which layer a loaded instructions file belongs to", () => {
		const cwd = "/work/proj/";
		expect(instructionScope("/work/proj/AGENTS.md", cwd)).toEqual({
			scope: "project",
			file: "AGENTS.md",
			dir: "/work/proj",
		});
		expect(instructionScope("/work/CLAUDE.md", cwd).scope).toBe("parent");
		expect(instructionScope("/AGENTS.md", cwd).scope).toBe("parent");
		expect(instructionScope("/home/u/.pi/agent/AGENTS.md", cwd).scope).toBe("global");
		expect(instructionScope("/work/project-b/AGENTS.md", cwd).scope).toBe("global");
	});
});
