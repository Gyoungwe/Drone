import { mkdir, mkdtemp, realpath, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import type { NshHostContext, RpcHandler } from "../types";
import { createKnowledgeHandlers } from "./knowledge";
import { parseFrontmatter } from "./knowledge-helpers";

function invoke(handlers: Record<string, RpcHandler>, name: string, ...args: unknown[]) {
	const fn = handlers[name];
	if (!fn) throw new Error(`Missing handler: ${name}`);
	return fn(...args);
}

async function createFixture() {
	const root = await realpath(await mkdtemp(join(tmpdir(), "kb-host-")));
	const agentDir = join(root, "agent");
	const defaultCwd = join(root, "workspace");
	const vaultDir = join(defaultCwd, "vault");
	await mkdir(agentDir, { recursive: true });
	await mkdir(vaultDir, { recursive: true });
	onTestFinished(() => rm(root, { recursive: true, force: true }));

	const ctx: NshHostContext = {
		backend: {},
		agentDir,
		defaultCwd,
		workspaceRoots: new Set([defaultCwd]),
		emitEvent: () => undefined,
	};
	return { root, agentDir, defaultCwd, vaultDir, ctx };
}

it("parses multiline YAML tags, inline tags, CRLF, and metadata fields", () => {
	const crlfNote =
		"---\r\nclass: Template\r\nstatus: generated\r\ntags:\r\n  - drone/system\r\n  - 'scRNA-seq'\r\n---\r\n# Title\r\n";
	expect(parseFrontmatter(crlfNote)).toEqual({
		class: "template",
		status: "generated",
		tags: ["drone/system", "scRNA-seq"],
	});
	expect(parseFrontmatter('---\ntags: [alpha, "beta"]\n---\nBody')).toEqual({
		tags: ["alpha", "beta"],
	});
});

it("allows binding an external vault only after pickVaultFolder and rejects unpicked/private paths", async () => {
	const { ctx } = await createFixture();
	const externalVault = await realpath(await mkdtemp(join(tmpdir(), "kb-ext-vault-")));
	onTestFinished(() => rm(externalVault, { recursive: true, force: true }));

	let chosen: string | null = null;
	const handlers = createKnowledgeHandlers(ctx, async () => chosen);

	await expect(
		invoke(handlers, "knowledge.bindVault", { name: "Ext", path: externalVault }),
	).rejects.toMatchObject({
		code: "PATH_OUTSIDE_WORKSPACE",
	});

	chosen = ctx.agentDir;
	await expect(invoke(handlers, "knowledge.pickVaultFolder")).rejects.toMatchObject({ code: "PRIVATE_PATH" });

	chosen = null;
	expect(await invoke(handlers, "knowledge.pickVaultFolder")).toBeNull();

	chosen = externalVault;
	expect(await invoke(handlers, "knowledge.pickVaultFolder")).toBe(externalVault);
	expect(ctx.workspaceRoots.has(externalVault)).toBe(false);

	const info = (await invoke(handlers, "knowledge.bindVault", {
		name: "My Obsidian",
		path: externalVault,
	})) as { path: string; active: boolean; name: string };
	expect(info).toMatchObject({ path: externalVault, active: true, name: "My Obsidian" });
	expect(ctx.workspaceRoots.has(externalVault)).toBe(true);
});

it("executes real tidyApply in auto-fix mode and stays read-only in check-only mode", async () => {
	const { ctx, vaultDir } = await createFixture();
	await writeFile(join(vaultDir, "note.md"), "# Note\n\nBody\n");

	const act = vi.fn(async (action: string) => {
		if (action === "createTidyPlan") {
			return { id: "plan-42", revision: 3, counts: { frontmatter: 2, links: 1 } };
		}
		if (action === "tidyApply") {
			return {
				batchId: "batch-99",
				items: [{ status: "applied" }, { status: "written" }, { status: "skipped" }],
			};
		}
		return null;
	});
	const query = vi.fn(async (q: string) => (q === "binding" ? { vault: vaultDir } : null));
	ctx.backend.knowledgeRead = { query, act } as unknown as NonNullable<
		NshHostContext["backend"]["knowledgeRead"]
	>;

	const handlers = createKnowledgeHandlers(ctx);
	await invoke(handlers, "knowledge.bindVault", { name: "Vault", path: vaultDir });

	const checkOnly = (await invoke(handlers, "knowledge.runTidy", vaultDir, { mode: "check-only" })) as {
		issuesFound: number;
		fixedCount: number;
		mode: string;
	};
	expect(checkOnly).toMatchObject({ issuesFound: 3, fixedCount: 0, mode: "check-only" });
	expect(act).toHaveBeenCalledTimes(1);

	const autoFix = (await invoke(handlers, "knowledge.runTidy", vaultDir, { mode: "auto-fix" })) as {
		issuesFound: number;
		fixedCount: number;
		batchId?: string;
		mode: string;
	};
	expect(autoFix).toMatchObject({ issuesFound: 3, fixedCount: 2, batchId: "batch-99", mode: "auto-fix" });
	expect(act).toHaveBeenCalledWith(
		"tidyApply",
		{ planId: "plan-42", revision: 3, exclude: [] },
		ctx.defaultCwd,
	);
});

it("filters hidden/system files & empty folders in knowledge.tree and preserves tags on createNote", async () => {
	const { ctx, vaultDir } = await createFixture();
	await mkdir(join(vaultDir, "Indexes"), { recursive: true });
	await mkdir(join(vaultDir, "_templates"), { recursive: true });
	await mkdir(join(vaultDir, "only-system"), { recursive: true });
	await mkdir(join(vaultDir, "research"), { recursive: true });
	await writeFile(join(vaultDir, "README.md"), "# Readme\n");
	await writeFile(join(vaultDir, "AGENTS.md"), "# Agents\n");
	await writeFile(join(vaultDir, "Indexes", "main.md"), "# Main Index\n");
	await writeFile(join(vaultDir, "_templates", "tpl.md"), "# Template\n");
	await writeFile(
		join(vaultDir, "only-system", "meta.md"),
		"---\r\ntags:\r\n  - drone/system\r\n---\r\n# System Meta\r\n",
	);
	await writeFile(join(vaultDir, "research", "paper.md"), "---\ntags: [biology]\n---\n# Real Paper\n");

	const handlers = createKnowledgeHandlers(ctx);
	await invoke(handlers, "knowledge.bindVault", { name: "Vault", path: vaultDir });

	const visible = (await invoke(handlers, "knowledge.tree")) as Array<{ path: string }>;
	expect(visible.map((n) => n.path)).toEqual(["research"]);

	const all = (await invoke(handlers, "knowledge.tree", { includeHidden: true })) as Array<{ path: string }>;
	const allPaths = all.map((n) => n.path);
	expect(allPaths).toContain("README.md");
	expect(allPaths).toContain("Indexes");
	expect(allPaths).toContain("only-system");

	const created = (await invoke(handlers, "knowledge.createNote", {
		path: "research/tagged.md",
		title: "Tagged Note",
		content: "# Tagged Note\n\nBody text",
		tags: ["scVI", "lung"],
	})) as { content: string; tags: string[] };
	expect(created.content).toContain("tags: [scVI, lung]");
	expect(created.content).toContain("# Tagged Note");
	expect(created.tags).toEqual(["scVI", "lung"]);
});

it("detects patch conflicts, supports safe rename/delete, and indexes relations beyond 100 notes", async () => {
	const { ctx, vaultDir } = await createFixture();
	const handlers = createKnowledgeHandlers(ctx);
	await invoke(handlers, "knowledge.bindVault", { name: "Vault", path: vaultDir });

	const doc = (await invoke(handlers, "knowledge.createNote", {
		path: "target.md",
		title: "Target Topic",
		content: "# Target Topic\n\nCore content.",
		tags: ["genomics", "rna"],
	})) as { updatedAt: number };

	const future = new Date(doc.updatedAt + 5000);
	await utimes(join(vaultDir, "target.md"), future, future);
	await expect(
		invoke(handlers, "knowledge.applyPatch", "target.md", "# Target Topic\n\nUpdated", {
			expectedUpdatedAt: String(doc.updatedAt),
		}),
	).rejects.toMatchObject({ code: "CONFLICT" });

	const refreshed = (await invoke(handlers, "knowledge.read", "target.md")) as { updatedAt: number };
	await invoke(
		handlers,
		"knowledge.applyPatch",
		"target.md",
		"---\ntags: [genomics, rna]\n---\n\n# Target Topic\n\nUpdated",
		{ expectedUpdatedAt: new Date(refreshed.updatedAt).toISOString() },
	);

	for (let i = 0; i < 105; i += 1) {
		await writeFile(join(vaultDir, `filler-${String(i).padStart(3, "0")}.md`), `# Filler ${i}\n`);
	}
	await writeFile(join(vaultDir, "z-linker.md"), "# Linker\n\nSee [[Target Topic|alias]] for details.\n");
	await writeFile(join(vaultDir, "z-related.md"), "---\ntags: [RNA, atlas]\n---\n# Related Note\n");

	const rels = (await invoke(handlers, "knowledge.relations", "target.md")) as {
		backlinks: Array<{ path: string }>;
		related: Array<{ path: string; sharedTags?: string[] }>;
	};
	expect(rels.backlinks.map((b) => b.path)).toEqual(["z-linker.md"]);
	expect(rels.related).toEqual([expect.objectContaining({ path: "z-related.md", sharedTags: ["RNA"] })]);

	const renamed = (await invoke(handlers, "knowledge.renameNote", "z-related.md", "sub/renamed.md")) as {
		path: string;
		title: string;
	};
	expect(renamed).toMatchObject({ path: "sub/renamed.md", title: "Related Note" });
	await expect(
		invoke(handlers, "knowledge.renameNote", "z-linker.md", "sub/renamed.md"),
	).rejects.toMatchObject({
		code: "CONFLICT",
	});
	await symlink(join(vaultDir, "target.md"), join(vaultDir, "link.md"));
	await expect(invoke(handlers, "knowledge.deleteNote", "link.md")).rejects.toMatchObject({
		code: "INVALID_PATH",
	});

	expect(await invoke(handlers, "knowledge.deleteNote", "sub/renamed.md")).toEqual({
		deleted: true,
		path: "sub/renamed.md",
	});
	await expect(invoke(handlers, "knowledge.deleteNote", "sub/renamed.md")).rejects.toMatchObject({
		code: "NOT_FOUND",
	});
});
