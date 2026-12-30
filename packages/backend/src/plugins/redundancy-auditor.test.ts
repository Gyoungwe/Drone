import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { buildBuiltinPackManifest } from "./command-index";
import { computePreviewDigest, PluginInstallTransactionManager } from "./install-transaction";
import { auditRedundancy } from "./redundancy-auditor";
import { getSciencePack } from "./science-packs";
import { validateSourceTreeEntries } from "./source-tree";

async function writeSkill(dir: string, name: string, body = "# Skill\n", withLock = false) {
	await mkdir(dir, { recursive: true });
	const md = `---\nname: ${name}\n---\n${body}`;
	await writeFile(join(dir, "SKILL.md"), md);
	if (withLock) {
		const sha256 = createHash("sha256").update(md).digest("hex");
		await writeFile(
			join(dir, ".drone-source.json"),
			JSON.stringify({ version: 1, sourceUrl: "https://example.org", files: [{ path: "SKILL.md", sha256 }] }),
		);
	}
}

async function setupFixture(onTestFinished: (fn: () => Promise<void> | void) => void) {
	const root = await mkdtemp(join(tmpdir(), "drone-redundancy-audit-"));
	const agentDir = join(root, "agent");
	const skillsRoot = join(agentDir, "skills");
	await mkdir(skillsRoot, { recursive: true });
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	return { root, agentDir, skillsRoot };
}

async function installPack(
	tx: PluginInstallTransactionManager,
	packId: "genomics" | "literature" | "compute",
) {
	const pack = getSciencePack(packId);
	if (!pack) throw new Error(`Missing builtin ${packId} pack`);
	const manifest = buildBuiltinPackManifest(pack);
	const files = validateSourceTreeEntries(
		manifest.skills.map((s) => ({
			relativePath: `skills/${s.id}/SKILL.md`,
			content: Buffer.from(`---\nname: ${s.id}\n---\n# ${s.id}\n`),
		})),
	);
	await tx.install({
		manifest,
		files,
		scope: "global",
		expectedPreviewDigest: computePreviewDigest({ manifest, files, scope: "global" }),
	});
}

async function seedRedundantFixture(agentDir: string, skillsRoot: string) {
	const tx = new PluginInstallTransactionManager(agentDir);
	for (const packId of ["genomics", "literature", "compute"] as const) await installPack(tx, packId);
	await writeSkill(
		join(skillsRoot, "alphagenome_single_variant_analysis"),
		"alphagenome_single_variant_analysis",
		"A".repeat(400),
		true,
	);
	await writeSkill(
		join(skillsRoot, "research-packs/scientific/skills/alphagenome"),
		"alphagenome",
		"B".repeat(200),
		true,
	);
	await writeSkill(join(skillsRoot, "clinvar_database"), "clinvar_database", "official", false);
	await writeSkill(join(skillsRoot, "clinvar-database"), "clinvar-database", "dup-slug", true);
	await writeSkill(
		join(skillsRoot, "research-packs/bioskills/clinvar-lookup"),
		"clinvar-lookup",
		"C".repeat(120),
		true,
	);
	await writeSkill(
		join(skillsRoot, "research-packs/bioskills/microbiome/taxonomy-assignment"),
		"taxonomy-assignment",
		"D".repeat(120),
		true,
	);
	await writeSkill(
		join(skillsRoot, "research-packs/scientific/skills/citation-management"),
		"citation-management",
		"E".repeat(100),
		true,
	);
	await writeSkill(
		join(skillsRoot, "research-packs/scientific/skills/ontology-term-resolution"),
		"ontology-term-resolution",
		"F".repeat(100),
		true,
	);
	await writeFile(join(agentDir, ".env"), "SUPER_SECRET_KEY=do_not_read_me\n");
	const mcpRaw = JSON.stringify({
		mcpServers: {
			"paper2agent-remote": {
				url: "https://paper2agent-alphagenome-mcp.hf.space",
				headers: { Authorization: "Bearer secret_tok" },
			},
			pubmed: { command: "npx", args: ["-y", "pubmed"], env: { NCBI_API_KEY: "secret_ncbi" } },
			"chembl-mcp": { command: "npx", args: ["chembl"], exposure: "deferred" },
			"pubchem-mcp": { command: "npx", args: ["pubchem"], enabled: false },
			"string-mcp": { url: "https://string.example/mcp" },
		},
	});
	await writeFile(join(agentDir, "mcp.json"), mcpRaw);
	return mcpRaw;
}

it("classifies all 4 redundancy categories with bilingual reasons and deduplicated savings", async ({
	onTestFinished,
}) => {
	const { agentDir, skillsRoot } = await setupFixture(onTestFinished);
	const mcpRaw = await seedRedundantFixture(agentDir, skillsRoot);

	const report = auditRedundancy(agentDir);
	expect(report.summary.byClassification.superseded_by_builtin).toBe(2);
	expect(report.summary.byClassification.duplicate_capability).toBe(5);
	expect(report.summary.byClassification.legacy_pack_bloat).toBe(2);
	expect(report.summary.byClassification.redundant_mcp).toBe(3);

	const serialized = JSON.stringify(report);
	expect(serialized).not.toContain("do_not_read_me");
	expect(serialized).not.toContain("secret_tok");
	expect(serialized).not.toContain("secret_ncbi");
	expect(await readFile(join(agentDir, "mcp.json"), "utf8")).toBe(mcpRaw);

	for (const item of report.items) {
		expect(item.reason.zh.length).toBeGreaterThan(0);
		expect(item.reason.en.length).toBeGreaterThan(0);
	}
	expect(report.mcpAdvisories.every((m) => !m.archivable)).toBe(true);

	const topLevelArchivable = report.archivableItems.filter(
		(i) =>
			!i.relativePath?.startsWith("research-packs/scientific/") &&
			!i.relativePath?.startsWith("research-packs/bioskills/"),
	);
	const expectedBytes = topLevelArchivable.reduce((s, i) => s + i.sizeBytes, 0);
	expect(report.summary.estimatedSavingsBytes).toBe(expectedBytes);
});

it("strictly protects user-authored skills (with >50 MiB notice) and skips symlinks", async ({
	onTestFinished,
}) => {
	const { root, agentDir, skillsRoot } = await setupFixture(onTestFinished);
	await writeSkill(join(skillsRoot, "ppt-master"), "ppt-master", "X".repeat(2048));
	await writeSkill(join(skillsRoot, "my-small-note"), "my-small-note", "tiny");

	const externalTarget = join(root, "external-magpie");
	await mkdir(externalTarget, { recursive: true });
	await writeFile(join(externalTarget, "secret.txt"), "external");
	await symlink(
		externalTarget,
		join(skillsRoot, "magpie-skills"),
		process.platform === "win32" ? "junction" : undefined,
	);

	const report = auditRedundancy(agentDir, { largeDirThresholdBytes: 1024 });
	const ppt = report.protectedItems.find((i) => i.name === "ppt-master");
	const small = report.protectedItems.find((i) => i.name === "my-small-note");
	const sym = report.protectedItems.find((i) => i.name === "magpie-skills");

	expect(ppt).toMatchObject({
		classification: "user_authored_protected",
		archivable: false,
		diskSizeWarning: true,
	});
	expect(small).toMatchObject({ classification: "user_authored_protected", archivable: false });
	expect(small?.diskSizeWarning).toBeUndefined();
	expect(sym).toMatchObject({ classification: "system_symlink_protected", archivable: false, sizeBytes: 0 });
	expect(report.archivableItems).toHaveLength(0);
});
