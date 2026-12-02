import { describe, expect, it } from "vitest";
import { folderOf, outputFolders } from "./pane-model";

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
});
