import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import type { NshHostContext, WorkspaceSearchFileEntry } from "../types";
import { createWorkspaceHandlers } from "./workspace";

async function setupWorkspace() {
	const root = await realpath(await mkdtemp(join(tmpdir(), "ws-search-")));
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	const agentDir = join(root, "agent");
	await mkdir(agentDir, { recursive: true });
	const ctx: NshHostContext = {
		backend: {},
		agentDir,
		defaultCwd: root,
		workspaceRoots: new Set([root]),
		emitEvent: () => undefined,
	};
	const handlers = createWorkspaceHandlers(ctx);
	const search = (cwd: string, query: string, limit?: number) => {
		const fn = handlers["workspace.searchFiles"];
		if (!fn) throw new Error("Missing workspace.searchFiles handler");
		return fn(cwd, query, limit) as Promise<WorkspaceSearchFileEntry[]>;
	};
	return { root, agentDir, ctx, search };
}

it("workspace.searchFiles truncates recursion at depth 4 and ignores excluded dirs and binary suffixes", async () => {
	const { root, search } = await setupWorkspace();
	const depth4 = join(root, "d1", "d2", "d3", "d4");
	const depth5 = join(depth4, "d5");
	await mkdir(depth5, { recursive: true });
	await writeFile(join(root, "pipeline.nf"), "nextflow\n");
	await writeFile(join(root, "analysis.R"), "x <- 1\n");
	await writeFile(join(depth4, "keep.py"), "print(1)\n");
	await writeFile(join(depth5, "too_deep.py"), "print(2)\n");

	for (const dir of ".git node_modules .venv __pycache__ dist build target .next .nsh".split(" ")) {
		await mkdir(join(root, dir), { recursive: true });
		await writeFile(join(root, dir, "ignored.ts"), "export {};\n");
	}
	for (const bin of ["fig.png", "paper.pdf", "archive.zip", "reads.fastq.gz", "align.bam", "mod.wasm"]) {
		await writeFile(join(root, bin), "binary");
	}
	await writeFile(join(root, "agent", "auth.json"), "{}");

	const results = await search(root, "");
	expect(results.map((r) => r.path)).toEqual(["analysis.R", "d1/d2/d3/d4/keep.py", "pipeline.nf"]);
	expect(results[0]).toMatchObject({ path: "analysis.R", name: "analysis.R", size: 7 });
});

it("workspace.searchFiles skips symlink files, symlink directory escapes, and cyclic symlinks", async () => {
	const { root, search } = await setupWorkspace();
	const outside = await realpath(await mkdtemp(join(tmpdir(), "ws-outside-")));
	onTestFinished(() => rm(outside, { recursive: true, force: true }));
	await writeFile(join(outside, "secret.txt"), "secret");
	await writeFile(join(root, "real.md"), "# ok\n");
	await symlink(join(outside, "secret.txt"), join(root, "link-file.txt"));
	await symlink(outside, join(root, "link-dir"));
	await symlink(root, join(root, "self-loop"));

	const results = await search(root, "");
	expect(results.map((r) => r.path)).toEqual(["real.md"]);
});

it("workspace.searchFiles matches case-insensitively with filename hits prioritized before directory-path hits", async () => {
	const { root, search } = await setupWorkspace();
	await mkdir(join(root, "alpha", "nested"), { recursive: true });
	await mkdir(join(root, "src"), { recursive: true });
	await writeFile(join(root, "alpha", "notes.md"), "dir hit");
	await writeFile(join(root, "alpha", "nested", "other.ts"), "deeper dir hit");
	await writeFile(join(root, "src", "AlphaReport.csv"), "name hit longer");
	await writeFile(join(root, "alpha.py"), "name hit shortest");

	const results = await search(root, "ALPHA");
	expect(results.map((r) => r.path)).toEqual([
		"alpha.py",
		"src/AlphaReport.csv",
		"alpha/notes.md",
		"alpha/nested/other.ts",
	]);
});

it("workspace.searchFiles clamps limit to 1..30 and defaults to 30", async () => {
	const { root, search } = await setupWorkspace();
	for (let i = 0; i < 40; i += 1) {
		await writeFile(join(root, `file-${String(i).padStart(2, "0")}.txt`), "x");
	}
	expect((await search(root, "")).length).toBe(30);
	expect((await search(root, "", 999)).length).toBe(30);
	expect((await search(root, "", 5)).length).toBe(5);
	expect((await search(root, "", 0)).length).toBe(1);
	expect((await search(root, "", -10)).length).toBe(1);
});

it("workspace.searchFiles rejects paths outside workspace and sensitive directories such as ~/.ssh and ~/.aws", async () => {
	const { root, agentDir, ctx, search } = await setupWorkspace();
	const outside = await realpath(await mkdtemp(join(tmpdir(), "ws-deny-")));
	onTestFinished(() => rm(outside, { recursive: true, force: true }));

	await expect(search(outside, "")).rejects.toMatchObject({ code: "PATH_OUTSIDE_WORKSPACE" });
	await expect(search(agentDir, "")).rejects.toMatchObject({ code: "PRIVATE_PATH" });

	const homeReal = await realpath(homedir());
	ctx.workspaceRoots.add(homeReal);
	await expect(search(join(homeReal, ".ssh"), "")).rejects.toMatchObject({ code: "PRIVATE_PATH" });
	await expect(search(join(homeReal, ".aws"), "")).rejects.toMatchObject({ code: "PRIVATE_PATH" });

	await mkdir(join(root, ".git", "hooks"), { recursive: true });
	await writeFile(join(root, ".git", "config"), '[remote "origin"]\n');
	await expect(search(join(root, ".git"), "")).rejects.toMatchObject({ code: "PRIVATE_PATH" });
	await expect(search(join(root, ".git", "hooks"), "")).rejects.toMatchObject({ code: "PRIVATE_PATH" });
	await expect(search(join(root, "..", "escaped"), "")).rejects.toMatchObject({
		code: "PATH_OUTSIDE_WORKSPACE",
	});
	await expect(search("relative/path", "")).rejects.toMatchObject({ code: "INVALID_PATH" });
});
