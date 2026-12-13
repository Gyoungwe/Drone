import { mkdir, mkdtemp, readdir, realpath, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import type { NshHostContext, RpcHandler } from "../types";
import { createKnowledgeHandlers } from "./knowledge";
import { parseFrontmatter, toPosixRel } from "./knowledge-helpers";

function invoke(handlers: Record<string, RpcHandler>, name: string, ...args: unknown[]) {
	const fn = handlers[name];
	if (!fn) throw new Error(`Missing handler: ${name}`);
	return fn(...args);
}

const expectErr = (p: unknown, code: string) => expect(p).rejects.toMatchObject({ code });

async function createFixture() {
	const root = await realpath(await mkdtemp(join(tmpdir(), "kb-host-")));
	const [agentDir, defaultCwd] = [join(root, "agent"), join(root, "workspace")];
	const vaultDir = join(defaultCwd, "vault");
	await Promise.all([mkdir(agentDir, { recursive: true }), mkdir(vaultDir, { recursive: true })]);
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

it("normalizes backslash relative paths to POSIX forward slashes", () => {
	expect(toPosixRel("/vault", "/vault/sub\\nested\\renamed.md")).toBe("sub/nested/renamed.md");
	expect(toPosixRel("/vault", "/vault/sub/renamed.md")).toBe("sub/renamed.md");
});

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

	await expectErr(
		invoke(handlers, "knowledge.bindVault", { name: "Ext", path: externalVault }),
		"PATH_OUTSIDE_WORKSPACE",
	);

	chosen = ctx.agentDir;
	await expectErr(invoke(handlers, "knowledge.pickVaultFolder"), "PRIVATE_PATH");

	chosen = null;
	expect(await invoke(handlers, "knowledge.pickVaultFolder")).toBeNull();

	chosen = externalVault;
	expect(await invoke(handlers, "knowledge.pickVaultFolder")).toBe(externalVault);
	expect(ctx.workspaceRoots.has(externalVault)).toBe(false);

	const info = await invoke(handlers, "knowledge.bindVault", { name: "My Obsidian", path: externalVault });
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

	const checkOnly = await invoke(handlers, "knowledge.runTidy", vaultDir, { mode: "check-only" });
	expect(checkOnly).toMatchObject({ issuesFound: 3, fixedCount: 0, mode: "check-only" });
	expect(act).toHaveBeenCalledTimes(1);

	const autoFix = await invoke(handlers, "knowledge.runTidy", vaultDir, { mode: "auto-fix" });
	expect(autoFix).toMatchObject({ issuesFound: 3, fixedCount: 2, batchId: "batch-99", mode: "auto-fix" });
	expect(act).toHaveBeenCalledWith(
		"tidyApply",
		{ planId: "plan-42", revision: 3, exclude: [] },
		ctx.defaultCwd,
	);
});

it("filters hidden/system files & empty folders in knowledge.tree and preserves tags on createNote", async () => {
	const { ctx, vaultDir } = await createFixture();
	for (const d of ["Indexes", "_templates", "only-system", "research"])
		await mkdir(join(vaultDir, d), { recursive: true });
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
	await expectErr(
		invoke(handlers, "knowledge.applyPatch", "target.md", "# Target Topic\n\nUpdated", {
			expectedUpdatedAt: String(doc.updatedAt),
		}),
		"CONFLICT",
	);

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

	expect(await invoke(handlers, "knowledge.renameNote", "z-related.md", "sub/renamed.md")).toMatchObject({
		path: "sub/renamed.md",
		title: "Related Note",
	});
	await expectErr(invoke(handlers, "knowledge.renameNote", "z-linker.md", "sub/renamed.md"), "CONFLICT");
	await symlink(join(vaultDir, "target.md"), join(vaultDir, "link.md"));
	await expectErr(invoke(handlers, "knowledge.deleteNote", "link.md"), "INVALID_PATH");

	expect(await invoke(handlers, "knowledge.deleteNote", "sub/renamed.md")).toEqual({
		deleted: true,
		path: "sub/renamed.md",
	});
	await expectErr(invoke(handlers, "knowledge.deleteNote", "sub/renamed.md"), "NOT_FOUND");
});

it("guards pickVaultFolder/bindVault against stale selection, symlink swap TOCTOU, concurrent reuse, and protected roots", async () => {
	const { ctx, defaultCwd } = await createFixture();
	const extA = await realpath(await mkdtemp(join(tmpdir(), "kb-ext-a-")));
	const extB = await realpath(await mkdtemp(join(tmpdir(), "kb-ext-b-")));
	onTestFinished(() => rm(extA, { recursive: true, force: true }));
	onTestFinished(() => rm(extB, { recursive: true, force: true }));

	let chosen: string | null = extA;
	const handlers = createKnowledgeHandlers(ctx, async () => chosen);

	// Picking and then cancelling must clear armed selectedVault
	expect(await invoke(handlers, "knowledge.pickVaultFolder")).toBe(extA);
	chosen = null;
	expect(await invoke(handlers, "knowledge.pickVaultFolder")).toBeNull();
	await expectErr(
		invoke(handlers, "knowledge.bindVault", { name: "Stale", path: extA }),
		"PATH_OUTSIDE_WORKSPACE",
	);

	// Swapping the picked directory to a symlink pointing elsewhere must fail closed
	chosen = extA;
	expect(await invoke(handlers, "knowledge.pickVaultFolder")).toBe(extA);
	await rm(extA, { recursive: true, force: true });
	await symlink(extB, extA);
	await expectErr(invoke(handlers, "knowledge.bindVault", { name: "Swapped", path: extA }), "INVALID_PATH");

	// Concurrent bindVault calls cannot double-consume one pickVaultFolder token
	let releaseActivate!: () => void;
	let markActivateEntered!: () => void;
	const activateEntered = new Promise<void>((resolve) => {
		markActivateEntered = resolve;
	});
	const slowCtx: NshHostContext = {
		...ctx,
		workspaceRoots: new Set([defaultCwd]),
		activateVault: () => {
			markActivateEntered();
			return new Promise<void>((resolve) => {
				releaseActivate = resolve;
			});
		},
	};
	chosen = extB;
	const slowHandlers = createKnowledgeHandlers(slowCtx, async () => chosen);
	expect(await invoke(slowHandlers, "knowledge.pickVaultFolder")).toBe(extB);
	const settled = await Promise.allSettled([
		invoke(slowHandlers, "knowledge.bindVault", { name: "First", path: extB }),
		invoke(slowHandlers, "knowledge.bindVault", { name: "Second", path: extB }),
		activateEntered.then(() => releaseActivate()),
	]);
	expect(settled.slice(0, 2).filter((r) => r.status === "fulfilled")).toHaveLength(1);
	expect(
		settled
			.slice(0, 2)
			.filter((r) => r.status === "rejected")
			.map((r) => (r.reason as { code?: string }).code),
	).toEqual(["PATH_OUTSIDE_WORKSPACE"]);

	// Protected root (~) must be rejected even if homedir is in workspaceRoots; regular files rejected cleanly
	const homeReal = await realpath(homedir());
	const broadHandlers = createKnowledgeHandlers({ ...ctx, workspaceRoots: new Set([defaultCwd, homeReal]) });
	await expectErr(invoke(broadHandlers, "knowledge.bindVault", { name: "Home", path: "~" }), "INVALID_PATH");

	const regularFile = join(defaultCwd, "not-a-dir.txt");
	await writeFile(regularFile, "plain");
	await expectErr(
		invoke(broadHandlers, "knowledge.bindVault", { name: "File", path: regularFile }),
		"INVALID_PATH",
	);
});

it("blocks non-pick bindVault on tmpdir and daily workspace variants", async () => {
	const { ctx, defaultCwd } = await createFixture();
	const homeReal = await realpath(homedir());
	const tmpReal = await realpath(tmpdir());
	const tmpHandlers = createKnowledgeHandlers({
		...ctx,
		agentDir: join(homeReal, ".pi", "agent"),
		workspaceRoots: new Set([defaultCwd, tmpReal]),
	});
	await expectErr(
		invoke(tmpHandlers, "knowledge.bindVault", { name: "Tmp", path: tmpdir() }),
		"INVALID_PATH",
	);

	const broadHandlers = createKnowledgeHandlers({ ...ctx, workspaceRoots: new Set([defaultCwd, homeReal]) });
	const dailyVariant =
		process.platform === "darwin" || process.platform === "win32"
			? join(homeReal, ".drone", "DAILY")
			: join(homeReal, ".drone", "daily");
	await expectErr(
		invoke(broadHandlers, "knowledge.bindVault", { name: "Daily", path: dailyVariant }),
		"INVALID_PATH",
	);
});

it("enforces fail-closed checks on applyPatch symlinks/deleted conflict, renameNote traversal/case-rename, and runTidy mode", async () => {
	const { ctx, vaultDir, root } = await createFixture();
	const act = vi.fn(async () => ({ id: "p-1", revision: 1, counts: { links: 1 } }));
	const query = vi.fn(async (q: string) => (q === "binding" ? { vault: vaultDir } : null));
	ctx.backend.knowledgeRead = { query, act } as unknown as NonNullable<
		NshHostContext["backend"]["knowledgeRead"]
	>;

	const handlers = createKnowledgeHandlers(ctx);
	await invoke(handlers, "knowledge.bindVault", { name: "Vault", path: vaultDir });

	const created = (await invoke(handlers, "knowledge.createNote", {
		path: "alpha.md",
		title: "Alpha",
		content: "# Alpha\n\nBody",
	})) as { updatedAt: number };
	await writeFile(join(vaultDir, "beta.md"), "# Beta\n");
	await symlink(join(vaultDir, "alpha.md"), join(vaultDir, "sym.md"));

	// applyPatch rejects internal symlink and invalid/deleted expectedUpdatedAt fail-closed
	await expectErr(invoke(handlers, "knowledge.applyPatch", "sym.md", "# Hacked"), "INVALID_PATH");
	await expectErr(
		invoke(handlers, "knowledge.applyPatch", "alpha.md", "# U", { expectedUpdatedAt: "" }),
		"CONFLICT",
	);
	await expectErr(
		invoke(handlers, "knowledge.applyPatch", "alpha.md", "# U", { expectedUpdatedAt: { bogus: true } }),
		"CONFLICT",
	);
	await rm(join(vaultDir, "alpha.md"));
	await expectErr(
		invoke(handlers, "knowledge.applyPatch", "alpha.md", "# R", {
			expectedUpdatedAt: String(created.updatedAt),
		}),
		"CONFLICT",
	);

	// renameNote rejects traversal, non-.md, symlink target, and cross-file collision
	await writeFile(join(vaultDir, "alpha.md"), "# Alpha\n");
	await expectErr(
		invoke(handlers, "knowledge.renameNote", "alpha.md", "../outside.md"),
		"PATH_OUTSIDE_WORKSPACE",
	);
	await expectErr(
		invoke(handlers, "knowledge.renameNote", "alpha.md", join(root, "outside.md")),
		"PATH_OUTSIDE_WORKSPACE",
	);
	await expectErr(invoke(handlers, "knowledge.renameNote", "alpha.md", "alpha.txt"), "INVALID_PATH");
	await expectErr(invoke(handlers, "knowledge.renameNote", "alpha.md", "sym.md"), "INVALID_PATH");

	if (process.platform === "darwin" || process.platform === "win32") {
		await expectErr(invoke(handlers, "knowledge.renameNote", "beta.md", "ALPHA.md"), "CONFLICT");
		const caseRenamed = (await invoke(handlers, "knowledge.renameNote", "alpha.md", "Alpha.md")) as {
			path: string;
		};
		expect(caseRenamed.path).toBe("Alpha.md");
		expect(await readdir(vaultDir)).toContain("Alpha.md");
	}

	// runTidy rejects unknown mode, non-object options, and relative vaultArg fail-closed without calling tidyApply
	await expectErr(invoke(handlers, "knowledge.runTidy", vaultDir, { mode: "dry-run" }), "INVALID_ARGS");
	await expectErr(invoke(handlers, "knowledge.runTidy", vaultDir, "check-only"), "INVALID_ARGS");
	await expectErr(
		invoke(handlers, "knowledge.runTidy", "relative-vault", { mode: "check-only" }),
		"INVALID_PATH",
	);
	expect(act).not.toHaveBeenCalled();
});

it("blocks parent-directory symlink traversal across applyPatch, createNote, renameNote, and deleteNote", async () => {
	const { ctx, vaultDir } = await createFixture();
	const handlers = createKnowledgeHandlers(ctx);
	await invoke(handlers, "knowledge.bindVault", { name: "Vault", path: vaultDir });
	await writeFile(join(vaultDir, "beta.md"), "# Beta\n");
	const realDir = join(vaultDir, "real-dir");
	await mkdir(realDir, { recursive: true });
	await writeFile(join(realDir, "secret.md"), "# Secret\n");
	await symlink(realDir, join(vaultDir, "link-dir"));

	await expectErr(
		invoke(handlers, "knowledge.applyPatch", "link-dir/secret.md", "# Overwritten"),
		"INVALID_PATH",
	);
	await expectErr(
		invoke(handlers, "knowledge.createNote", { path: "link-dir/new.md", title: "New" }),
		"INVALID_PATH",
	);
	await expectErr(
		invoke(handlers, "knowledge.renameNote", "link-dir/secret.md", "stolen.md"),
		"INVALID_PATH",
	);
	await expectErr(invoke(handlers, "knowledge.renameNote", "beta.md", "link-dir/moved.md"), "INVALID_PATH");
	await expectErr(invoke(handlers, "knowledge.deleteNote", "link-dir/secret.md"), "INVALID_PATH");
});
