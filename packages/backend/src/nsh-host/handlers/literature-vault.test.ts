import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { createNshRouter } from "../router";
import type { LiteratureAnnotation, LiteratureRecord, NshHostContext } from "../types";
import { MAX_NOTE_BYTES } from "./literature-vault";

async function makeVaultFixture() {
	const root = await realpath(await mkdtemp(join(tmpdir(), "lit-vault-")));
	const agentDir = join(root, "agent");
	const vaultDir = join(root, "vault");
	const stateDir = join(agentDir, "drone", "nsh");
	await Promise.all([mkdir(stateDir, { recursive: true }), mkdir(vaultDir, { recursive: true })]);
	onTestFinished(() => rm(root, { recursive: true, force: true }));

	const paperId = "f".repeat(64);
	const record: LiteratureRecord = {
		id: paperId,
		title: "Single-Cell Atlas of Immunity",
		authors: "Alice, Bob",
		journal: "Nature",
		year: 2026,
		doi: "10.1000/atlas",
		category: "Immunology",
		verification: "verified",
		abstractEn: "English abstract text.",
		abstractZh: "中文摘要内容。",
		previewKind: "html",
		previewPath: "https://doi.org/10.1000/atlas",
	};
	await writeFile(join(stateDir, "literature.json"), JSON.stringify([record], null, 2));
	const vaultStateName = `vaults-${createHash("sha256").update(root).digest("hex")}.json`;
	await writeFile(
		join(stateDir, vaultStateName),
		JSON.stringify([{ id: "v1", name: "Main", path: vaultDir, active: true }], null, 2),
	);

	const ctx: NshHostContext = {
		backend: {},
		agentDir,
		defaultCwd: root,
		workspaceRoots: new Set([root]),
		emitEvent: () => undefined,
	};
	return { vaultDir, paperId, router: createNshRouter(ctx) };
}

it("exports all or selected annotations in sortIndex order with color/kind metadata and optional abstract", async () => {
	const { vaultDir, paperId, router } = await makeVaultFixture();

	// Empty annotations rejected
	await expect(router.invoke("literature.annotations.exportToVault", [paperId])).rejects.toMatchObject({
		code: "INVALID_ARGS",
	});

	const late = (await router.invoke("literature.annotations.create", [
		paperId,
		{
			page: 5,
			kind: "area",
			color: "purple",
			rects: [{ x: 0.1, y: 0.4, w: 0.5, h: 0.3 }],
			quote: "",
			comment: "Follow up on Fig 4C",
		},
	])) as LiteratureAnnotation;

	const early = (await router.invoke("literature.annotations.create", [
		paperId,
		{
			page: 2,
			kind: "highlight",
			color: "yellow",
			rects: [{ x: 0.1, y: 0.2, w: 0.7, h: 0.03 }],
			quote: "T-cell exhaustion is reversible",
			comment: "Core claim",
		},
	])) as LiteratureAnnotation;

	const res = (await router.invoke("literature.annotations.exportToVault", [
		paperId,
		{ includeAbstract: true },
	])) as { path: string; title: string };
	expect(res.path).toBe("Literature/Single-Cell Atlas of Immunity.md");

	const md = await readFile(join(vaultDir, res.path), "utf8");
	expect(md).toContain("## Abstract");
	expect(md).toContain("中文摘要内容。");
	expect(md).toContain("### p.2 · [Highlight] (Yellow · Key Finding)");
	expect(md).toContain("> T-cell exhaustion is reversible");
	expect(md).toContain("Core claim");
	expect(md).toContain("### p.5 · [Area] (Purple · Idea)");
	expect(md).toContain("Follow up on Fig 4C");
	expect(md.indexOf("p.2")).toBeLessThan(md.indexOf("p.5"));

	// Filtered export by annotationIds
	const filtered = (await router.invoke("literature.annotations.exportToVault", [
		paperId,
		{ annotationIds: [late.id], title: "Selected Only" },
	])) as { path: string; title: string };
	const filteredMd = await readFile(join(vaultDir, filtered.path), "utf8");
	expect(filteredMd).toContain("Follow up on Fig 4C");
	expect(filteredMd).not.toContain(early.quote);
});

it("refuses to write vault note exceeding MAX_NOTE_BYTES without corrupting existing file", async () => {
	const { vaultDir, paperId, router } = await makeVaultFixture();
	await router.invoke("literature.annotations.create", [
		paperId,
		{ page: 1, kind: "highlight", color: "yellow", quote: "Important", comment: "Note" },
	]);
	const notePath = join(vaultDir, "Literature", "Oversized Target.md");
	await mkdir(join(vaultDir, "Literature"), { recursive: true });
	const nearLimit = `${"a".repeat(MAX_NOTE_BYTES - 16)}\n`;
	await writeFile(notePath, nearLimit);

	await expect(
		router.invoke("literature.annotations.exportToVault", [paperId, { title: "Oversized Target" }]),
	).rejects.toMatchObject({ code: "INVALID_FILE" });
	expect(await readFile(notePath, "utf8")).toBe(nearLimit);
});
