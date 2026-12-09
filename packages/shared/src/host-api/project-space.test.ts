import { Check } from "typebox/value";
import { describe, expect, it } from "vitest";
import { channelOf } from "./define";
import { PROJECT_AGENTS_MAX_BYTES, ProjectMetaSchema, ProjectSpaceContract } from "./project-space";

describe("ProjectSpaceContract", () => {
	it("binds get/set to projectSpace channels for the desktop", () => {
		for (const method of ["getProjectMeta", "setProjectMeta"] as const) {
			expect(channelOf(ProjectSpaceContract, method)).toBe(`projectSpace:${method}`);
			expect(ProjectSpaceContract.methods[method].access).toBe("desktop");
		}
	});

	it("accepts patches within limits and clears with empty values", () => {
		const { args } = ProjectSpaceContract.methods.setProjectMeta;
		expect(
			Check(args, ["/p", { description: "简介", stage: "分析", defaultHost: "hpc-1", botIds: ["scout"] }]),
		).toBe(true);
		expect(Check(args, ["/p", { description: "", stage: "", defaultHost: "", botIds: [] }])).toBe(true);
		expect(Check(args, ["/p", { description: "长".repeat(501) }])).toBe(false);
		expect(Check(args, ["/p", { stage: "阶".repeat(33) }])).toBe(false);
		expect(Check(args, ["/p", { defaultHost: "bad host" }])).toBe(false);
		expect(Check(args, ["/p", { botIds: ["Bad_ID"] }])).toBe(false);
		expect(Check(args, ["/p", { other: 1 }])).toBe(false);
	});

	it("binds AGENTS.md read/write to desktop-only channels and caps the text", () => {
		for (const method of ["readProjectAgents", "writeProjectAgents"] as const) {
			expect(channelOf(ProjectSpaceContract, method)).toBe(`projectSpace:${method}`);
			expect(ProjectSpaceContract.methods[method].access).toBe("desktop");
		}
		const { args } = ProjectSpaceContract.methods.writeProjectAgents;
		expect(Check(args, ["/p", "# 口径"])).toBe(true);
		expect(Check(args, ["/p", "a".repeat(PROJECT_AGENTS_MAX_BYTES + 1)])).toBe(false);
	});

	it("keeps stored metadata to one-line stages and unique bot ids", () => {
		expect(Check(ProjectMetaSchema, {})).toBe(true);
		expect(Check(ProjectMetaSchema, { stage: "两\n行" })).toBe(false);
		for (const separator of ["\r", "\v", "\f", "\u0085", "\u2028", "\u2029"])
			expect(Check(ProjectMetaSchema, { stage: `两${separator}行` })).toBe(false);
		expect(Check(ProjectMetaSchema, { botIds: ["scout", "scout"] })).toBe(false);
		expect(Check(ProjectMetaSchema, { botIds: [] })).toBe(false);
	});

	it("binds project migration preview and execute to desktop-only channels", () => {
		for (const method of ["previewProjectMigration", "migrateProjectDirectory"] as const) {
			expect(channelOf(ProjectSpaceContract, method)).toBe(`projectSpace:${method}`);
			expect(ProjectSpaceContract.methods[method].access).toBe("desktop");
		}
		expect(Check(ProjectSpaceContract.methods.previewProjectMigration.args, ["/a", "/b"])).toBe(true);
		expect(
			Check(ProjectSpaceContract.methods.migrateProjectDirectory.args, [
				{ sourceCwd: "/a", targetCwd: "/b", moveFiles: false },
			]),
		).toBe(true);
		expect(
			Check(ProjectSpaceContract.methods.migrateProjectDirectory.args, [
				{ sourceCwd: "/a", targetCwd: "/b", extra: 1 },
			]),
		).toBe(false);
	});
});
