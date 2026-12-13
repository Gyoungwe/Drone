import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { loadWorkspaces, rememberProjectPattern } from "../src/permissions/workspaces.ts";

it("reads legacy workspace fields but refuses corrupt writes", ({ onTestFinished }) => {
	const dir = mkdtempSync(join(tmpdir(), "workspace-"));
	onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
	const file = join(dir, "workspaces.json");
	writeFileSync(file, JSON.stringify({ projects: { [dir]: { allowed: ["ok", null, ""] } } }));
	expect(loadWorkspaces(dir).projects[dir]).toEqual({ allowed: ["ok"], roots: [] });
	writeFileSync(file, "{");
	expect(() => rememberProjectPattern(dir, dir, "pattern")).toThrow();
});
