import { link, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { taskWriteAllowed } from "@gyoungwe/drone-harness";
import { afterEach, expect, it } from "vitest";

const dirs: string[] = [];
afterEach(async () => {
	for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});
async function fixture() {
	const dir = await mkdtemp(join(tmpdir(), "task-write-"));
	dirs.push(dir);
	return realpath(dir);
}
it("allows ordinary new and existing files only under the approved canonical directory", async () => {
	const root = await fixture();
	await writeFile(join(root, "report.csv"), "x");
	expect(await taskWriteAllowed([root], join(root, "report.csv"))).toBe(true);
	expect(await taskWriteAllowed([root], join(root, "new", "result.csv"))).toBe(true);
	expect(await taskWriteAllowed([root], resolve(root, "..", "outside.csv"))).toBe(false);
	expect(await taskWriteAllowed([root], root)).toBe(false);
	expect(await taskWriteAllowed(undefined, join(root, "a"))).toBe(false);
});
it.each([
	".env",
	"auth.json",
	"permissions.json",
	".git/config",
	".ssh/key",
	".pi/agent/models.json",
	"private.pem",
	".mcp.json",
])("does not cover sensitive path %s", async (name) => {
	const root = await fixture();
	expect(await taskWriteAllowed([root], join(root, name))).toBe(false);
});
it("rejects symlink escape, including a not-yet-created target", async () => {
	const root = await fixture(),
		outside = await fixture();
	await symlink(outside, join(root, "escape"), process.platform === "win32" ? "junction" : "dir");
	expect(await taskWriteAllowed([root], join(root, "escape", "new.csv"))).toBe(false);
});
it("does not automatically approve overwriting an externally hard-linked file", async () => {
	const root = await fixture(),
		external = await fixture();
	const source = join(external, "protected.txt");
	await writeFile(source, "fixture");
	const target = join(root, "innocent.txt");
	await link(source, target);
	expect(await taskWriteAllowed([root], target)).toBe(false);
});
