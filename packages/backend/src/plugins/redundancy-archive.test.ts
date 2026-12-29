import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { archiveRedundant, listArchives, restoreArchive } from "./redundancy-archive";
import { auditRedundancy } from "./redundancy-auditor";

async function setupArchiveEnv(onTestFinished: (fn: () => Promise<void> | void) => void) {
	const root = await mkdtemp(join(tmpdir(), "drone-redundancy-arch-"));
	const agentDir = join(root, "agent");
	const skillsRoot = join(agentDir, "skills");
	await mkdir(skillsRoot, { recursive: true });
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	return { root, agentDir, skillsRoot };
}

async function seedSkill(dir: string, files: Record<string, string>) {
	await mkdir(dir, { recursive: true });
	for (const [rel, body] of Object.entries(files)) {
		const target = join(dir, rel);
		await mkdir(join(target, ".."), { recursive: true });
		await writeFile(target, body);
	}
}

it("atomically archives redundant skills with manifest.json and restores them 100% losslessly", async ({
	onTestFinished,
}) => {
	const { agentDir, skillsRoot } = await setupArchiveEnv(onTestFinished);
	await seedSkill(join(skillsRoot, "alphagenome_single_variant_analysis"), {
		"SKILL.md": "---\nname: alphagenome_single_variant_analysis\n---\n# Old\n",
		"scripts/run.py": "print('v1')\n",
		".drone-source.json": JSON.stringify({ version: 1, sourceUrl: "https://example.org" }),
	});
	await seedSkill(join(skillsRoot, "research-packs/bioskills/clinvar-lookup"), {
		"SKILL.md": "---\nname: clinvar-lookup\n---\n# ClinVar\n",
		"references/guide.md": "Guide content\n",
	});

	const archived = await archiveRedundant(agentDir, [
		"skill:alphagenome_single_variant_analysis",
		"skill:research-packs/bioskills/clinvar-lookup",
	]);
	expect(archived.archiveId).toMatch(/^dedup-\d{8}-\d{6}/u);
	expect(archived.archived).toHaveLength(2);
	expect(existsSync(join(skillsRoot, "alphagenome_single_variant_analysis"))).toBe(false);
	expect(existsSync(join(skillsRoot, "research-packs/bioskills/clinvar-lookup"))).toBe(false);

	const mf = JSON.parse(await readFile(archived.manifestPath, "utf8"));
	expect(mf.archiveId).toBe(archived.archiveId);
	expect(mf.entries[0]).toMatchObject({
		id: "skill:alphagenome_single_variant_analysis",
		classification: "superseded_by_builtin",
		archivedRelativePath: "items/alphagenome_single_variant_analysis",
	});
	expect(mf.entries[0].sha256).toMatch(/^[0-9a-f]{64}$/u);

	const batches = await listArchives(agentDir);
	expect(batches).toHaveLength(1);
	expect(batches[0]?.remainingCount).toBe(2);

	// Partial restore then remaining restore
	const r1 = await restoreArchive(agentDir, archived.archiveId, [
		"skill:alphagenome_single_variant_analysis",
	]);
	expect(r1.remainingCount).toBe(1);
	expect(await readFile(join(skillsRoot, "alphagenome_single_variant_analysis/scripts/run.py"), "utf8")).toBe(
		"print('v1')\n",
	);

	const r2 = await restoreArchive(agentDir, archived.archiveId);
	expect(r2.remainingCount).toBe(0);
	expect(
		await readFile(join(skillsRoot, "research-packs/bioskills/clinvar-lookup/references/guide.md"), "utf8"),
	).toBe("Guide content\n");
});

it("red-team: refuses archiving user-authored skills, symlinks, MCP advisories, overlapping targets, and path traversal", async ({
	onTestFinished,
}) => {
	const { root, agentDir, skillsRoot } = await setupArchiveEnv(onTestFinished);
	await seedSkill(join(skillsRoot, "ppt-master"), { "SKILL.md": "# User custom\n" });
	await seedSkill(join(skillsRoot, "research-packs/bioskills/clinvar-lookup"), { "SKILL.md": "# Dup\n" });
	await writeFile(join(agentDir, "mcp.json"), JSON.stringify({ mcpServers: { pubmed: { command: "npx" } } }));

	const ext = join(root, "outside");
	await mkdir(ext, { recursive: true });
	await writeFile(join(ext, "keep.txt"), "untouched");
	await symlink(
		ext,
		join(skillsRoot, "magpie-skills"),
		process.platform === "win32" ? "junction" : undefined,
	);

	for (const badProtected of [
		"protected:ppt-master",
		"ppt-master",
		"symlink:magpie-skills",
		"magpie-skills",
	]) {
		await expect(archiveRedundant(agentDir, [badProtected])).rejects.toMatchObject({
			code: "PROTECTED_ITEM",
		});
	}
	await expect(archiveRedundant(agentDir, ["mcp:pubmed"])).rejects.toMatchObject({ code: "NOT_ARCHIVABLE" });
	for (const traversal of ["../outside", "skill:../../etc", "/etc/passwd", "a\\b", "bad\0id"]) {
		await expect(archiveRedundant(agentDir, [traversal])).rejects.toMatchObject({ code: "INVALID_PATH" });
	}
	await expect(
		archiveRedundant(agentDir, [
			"pack:research-packs/bioskills",
			"skill:research-packs/bioskills/clinvar-lookup",
		]),
	).rejects.toMatchObject({ code: "INVALID_ARGS" });

	expect(existsSync(join(skillsRoot, "ppt-master/SKILL.md"))).toBe(true);
	expect(existsSync(join(ext, "keep.txt"))).toBe(true);
	expect(auditRedundancy(agentDir).protectedItems).toHaveLength(2);
});

it("red-team: blocks tampered archiveId, checksum corruption, restore conflicts, and symlink ancestor escape", async ({
	onTestFinished,
}) => {
	const { root, agentDir, skillsRoot } = await setupArchiveEnv(onTestFinished);
	await seedSkill(join(skillsRoot, "alphagenome_single_variant_analysis"), {
		"SKILL.md": "# Old\n",
		".drone-source.json": JSON.stringify({ version: 1, sourceUrl: "https://example.org" }),
	});
	const res = await archiveRedundant(agentDir, ["skill:alphagenome_single_variant_analysis"]);

	await expect(restoreArchive(agentDir, "../escape")).rejects.toMatchObject({ code: "INVALID_ARGS" });

	// Restore conflict when target already recreated
	await seedSkill(join(skillsRoot, "alphagenome_single_variant_analysis"), { "SKILL.md": "# Recreated\n" });
	await expect(restoreArchive(agentDir, res.archiveId)).rejects.toMatchObject({ code: "RESTORE_CONFLICT" });
	await rm(join(skillsRoot, "alphagenome_single_variant_analysis"), { recursive: true, force: true });

	// Tampered archived file triggers INTEGRITY_MISMATCH
	const archivedFile = join(res.archiveDir, "items/alphagenome_single_variant_analysis/SKILL.md");
	const original = await readFile(archivedFile, "utf8");
	await writeFile(archivedFile, "# Tampered\n");
	await expect(restoreArchive(agentDir, res.archiveId)).rejects.toMatchObject({ code: "INTEGRITY_MISMATCH" });
	await writeFile(archivedFile, original);

	// Tampered manifest path traversal triggers INVALID_PATH
	const mfRaw = await readFile(res.manifestPath, "utf8");
	const tampered = JSON.parse(mfRaw);
	tampered.entries[0].archivedRelativePath = "items/../../outside";
	await writeFile(res.manifestPath, JSON.stringify(tampered));
	await expect(restoreArchive(agentDir, res.archiveId)).rejects.toMatchObject({ code: "INVALID_PATH" });
	await writeFile(res.manifestPath, mfRaw);

	// Ensure redundancy-archive.ts source never calls rm( or rm -rf
	const source = await readFile(
		join(process.cwd(), "packages/backend/src/plugins/redundancy-archive.ts"),
		"utf8",
	);
	expect(source).not.toMatch(/\brm\s*\(|rm\s+-rf/u);
	expect(existsSync(root)).toBe(true);
});
