import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import type {
	PluginPreviewResult,
	PluginsCheckUpdatesResult,
	PluginsInstallResult,
} from "@gyoungwe/drone-contracts/nsh-protocol";
import { expect, it, vi } from "vitest";
import { createPluginHandlers } from "../nsh-host/handlers/plugins";
import type { NshHostContext } from "../nsh-host/types";
import { buildBuiltinPackManifest } from "./command-index";
import { computePreviewDigest, PluginInstallTransactionManager } from "./install-transaction";
import { discoverLocalAntigravityPlugins } from "./local-ag-discovery";
import { archiveRedundant, listArchives, restoreArchive } from "./redundancy-archive";
import { auditRedundancy } from "./redundancy-auditor";
import { buildPackContext } from "./resource-proposal-contexts";
import { extractSkillsFromTarGz } from "./science-archive";
import { BUNDLED_SCIENCE_ARCHIVE_SHA256 } from "./science-bundled-source";
import { materializeBuiltinPackFiles, resolveScienceCacheDir } from "./science-fetch";
import { getSciencePack, SCIENCE_PACKS } from "./science-packs";
import { readSafeSourceTree, validateSourceTreeEntries } from "./source-tree";

async function makeSandbox(onTestFinished: (fn: () => Promise<void> | void) => void, prefix: string) {
	const root = await mkdtemp(join(tmpdir(), prefix));
	const agentDir = join(root, "agent");
	await mkdir(join(agentDir, "skills"), { recursive: true });
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	return { root, agentDir };
}

async function installGenomicsPack(agentDir: string) {
	const genomics = getSciencePack("genomics");
	if (!genomics) throw new Error("missing genomics");
	const tx = new PluginInstallTransactionManager(agentDir);
	const manifest = buildBuiltinPackManifest(genomics);
	const files = validateSourceTreeEntries(
		manifest.skills.map((s) => ({
			relativePath: `skills/${s.id}/SKILL.md`,
			content: Buffer.from(`---\nname: ${s.id}\n---\n# ${s.id}\n`),
		})),
	);
	const inst = await tx.install({
		manifest,
		files,
		scope: "global",
		expectedPreviewDigest: computePreviewDigest({ manifest, files, scope: "global" }),
	});
	return { tx, installId: inst.record.installId };
}

it("P0-5: installs all 6 science packs cleanly on a zero-Antigravity machine (45 unique skills, 0 credentials)", async ({
	onTestFinished,
}) => {
	const { agentDir } = await makeSandbox(onTestFinished, "drone-clean-no-ag-");
	const allInstalledSkills = new Set<string>();
	for (const pack of SCIENCE_PACKS) {
		const res = await materializeBuiltinPackFiles(agentDir, pack, { localPluginRoots: [] });
		expect(res.degradedReason).toBeUndefined();
		if (pack.skills.length > 0) {
			expect(res.sourceOrigin).toBe("drone_bundled");
			expect(res.bundleSha256).toBe(BUNDLED_SCIENCE_ARCHIVE_SHA256);
		}
		for (const skillId of pack.skills) {
			expect(res.files.some((f) => f.relativePath === `skills/${skillId}/SKILL.md`)).toBe(true);
			allInstalledSkills.add(skillId);
		}
		expect(res.files.some((f) => f.relativePath.toLowerCase().includes("skills/credentials/"))).toBe(false);
	}
	expect(allInstalledSkills.size).toBe(45);
	const litPack = getSciencePack("literature");
	if (!litPack) throw new Error("missing literature pack");
	const ctx = buildPackContext(
		litPack,
		"install_missing",
		{ uv: true, uvx: true, npx: true },
		{ localPluginRoots: [] },
	);
	expect(ctx.sourceRepo).toContain(BUNDLED_SCIENCE_ARCHIVE_SHA256.slice(0, 12));
	expect(ctx.metadata?.sourceOrigin).toBe("drone_bundled");
});

it("P0-5: upgrades stale legacy 370f8f33 cache and honors local AG plugins when present", async ({
	onTestFinished,
}) => {
	const { root, agentDir } = await makeSandbox(onTestFinished, "drone-stale-cache-");
	const cacheDir = resolveScienceCacheDir(agentDir);
	await mkdir(join(cacheDir, "skills", "pubmed_database"), { recursive: true });
	await writeFile(
		join(cacheDir, "skills", "pubmed_database", "SKILL.md"),
		"---\nname: pubmed\n---\nOLD-370f8f33\n",
	);
	await mkdir(join(cacheDir, "skills", "alphagenome_single_variant_analysis"), { recursive: true });
	await writeFile(join(cacheDir, "skills", "alphagenome_single_variant_analysis", "SKILL.md"), "# Old\n");

	const litPack = getSciencePack("literature");
	if (!litPack) throw new Error("missing literature pack");
	const upgraded = await materializeBuiltinPackFiles(agentDir, litPack, { localPluginRoots: [] });
	expect(upgraded.fromCache).toBe(false);
	const pubmedMd = upgraded.files
		.find((f) => f.relativePath === "skills/pubmed_database/SKILL.md")
		?.content.toString("utf8");
	expect(pubmedMd).not.toContain("OLD-370f8f33");
	expect(upgraded.files.some((f) => f.relativePath === "skills/citation_checker/SKILL.md")).toBe(true);

	const localAgRoot = join(root, "local-ag", "scientific-literature");
	await mkdir(join(localAgRoot, "skills", "citation_checker"), { recursive: true });
	await writeFile(
		join(localAgRoot, "skills", "citation_checker", "SKILL.md"),
		"---\nname: citation-checker\n---\nLOCAL-AG-CUSTOM-1.1.0\n",
	);
	const agentDir2 = join(root, "agent2");
	await mkdir(agentDir2, { recursive: true });
	const withAg = await materializeBuiltinPackFiles(agentDir2, litPack, { localPluginRoots: [localAgRoot] });
	expect(withAg.sourceOrigin).toBe("mixed");
	expect(
		withAg.files.find((f) => f.relativePath === "skills/citation_checker/SKILL.md")?.content.toString("utf8"),
	).toContain("LOCAL-AG-CUSTOM-1.1.0");
});

it("P0-7 (reachability): refuses archiving when replacement is missing or disabled", async ({
	onTestFinished,
}) => {
	const { agentDir } = await makeSandbox(onTestFinished, "drone-p07-reach-");
	const skillsRoot = join(agentDir, "skills");
	await mkdir(join(skillsRoot, "alphagenome_single_variant_analysis"), { recursive: true });
	await writeFile(join(skillsRoot, "alphagenome_single_variant_analysis", "SKILL.md"), "# Old\n");
	await writeFile(
		join(skillsRoot, "alphagenome_single_variant_analysis", ".drone-source.json"),
		JSON.stringify({ version: 1, sourceUrl: "https://example.org" }),
	);
	expect(auditRedundancy(agentDir).archivableItems).toHaveLength(0);

	const { tx, installId } = await installGenomicsPack(agentDir);
	await tx.toggle({ installId, enabled: false, skillId: "alphagenome_model" });
	expect(auditRedundancy(agentDir).archivableItems).toHaveLength(0);

	await tx.toggle({ installId, enabled: true, skillId: "alphagenome_model" });
	expect(auditRedundancy(agentDir).archivableItems.map((i) => i.id)).toContain(
		"skill:alphagenome_single_variant_analysis",
	);
});

it("P0-7 (mixed/unknown packs & concurrency): protects user leaves and allocates unique archive dirs", async ({
	onTestFinished,
}) => {
	const { agentDir } = await makeSandbox(onTestFinished, "drone-p07-mixed-");
	const skillsRoot = join(agentDir, "skills");
	await installGenomicsPack(agentDir);
	await mkdir(join(skillsRoot, "alphagenome_single_variant_analysis"), { recursive: true });
	await writeFile(join(skillsRoot, "alphagenome_single_variant_analysis", "SKILL.md"), "# Old\n");
	await writeFile(
		join(skillsRoot, "alphagenome_single_variant_analysis", ".drone-source.json"),
		JSON.stringify({ version: 1, sourceUrl: "https://example.org" }),
	);
	await mkdir(join(skillsRoot, "research-packs", "bioskills", "clinvar-lookup"), { recursive: true });
	const oldClinvarMd = "# Old\n";
	await writeFile(
		join(skillsRoot, "research-packs", "bioskills", "clinvar-lookup", "SKILL.md"),
		oldClinvarMd,
	);
	await writeFile(
		join(skillsRoot, "research-packs", "bioskills", "clinvar-lookup", ".drone-source.json"),
		JSON.stringify({
			version: 1,
			sourceUrl: "https://example.org",
			files: [{ path: "SKILL.md", sha256: createHash("sha256").update(oldClinvarMd).digest("hex") }],
		}),
	);
	await mkdir(join(skillsRoot, "research-packs", "bioskills", "my-lab-secret-skill"), { recursive: true });
	await writeFile(
		join(skillsRoot, "research-packs", "bioskills", "my-lab-secret-skill", "SKILL.md"),
		"# User Lab Proprietary Protocol\n",
	);
	await mkdir(join(skillsRoot, "research-packs", "my-custom-pack", "tool-a"), { recursive: true });
	await writeFile(join(skillsRoot, "research-packs", "my-custom-pack", "tool-a", "SKILL.md"), "# Custom\n");

	const report = auditRedundancy(agentDir);
	expect(
		report.protectedItems.some((p) => p.relativePath === "research-packs/bioskills/my-lab-secret-skill"),
	).toBe(true);
	expect(report.protectedItems.some((p) => p.relativePath === "research-packs/bioskills")).toBe(true);
	expect(report.protectedItems.some((p) => p.relativePath === "research-packs/my-custom-pack")).toBe(true);
	await expect(archiveRedundant(agentDir, ["pack:research-packs/bioskills"])).rejects.toMatchObject({
		code: "PROTECTED_ITEM",
	});

	const [arch1, arch2] = await Promise.all([
		archiveRedundant(agentDir, ["skill:research-packs/bioskills/clinvar-lookup"]),
		archiveRedundant(agentDir, ["skill:alphagenome_single_variant_analysis"]),
	]);
	expect(arch1.archiveId).not.toBe(arch2.archiveId);
	expect(
		await readFile(
			join(skillsRoot, "research-packs", "bioskills", "my-lab-secret-skill", "SKILL.md"),
			"utf8",
		),
	).toBe("# User Lab Proprietary Protocol\n");
	expect(existsSync(join(skillsRoot, "research-packs", "bioskills", "clinvar-lookup"))).toBe(false);
});

it("P0-7 (corrupt manifest): skips archives missing originalPath in listArchives and rejects restore", async ({
	onTestFinished,
}) => {
	const { agentDir } = await makeSandbox(onTestFinished, "drone-p07-corrupt-");
	const badArchiveDir = join(agentDir, "drone", "archive", "dedup-20261230-000001");
	await mkdir(badArchiveDir, { recursive: true });
	await writeFile(
		join(badArchiveDir, "manifest.json"),
		JSON.stringify({
			schemaVersion: 1,
			archiveId: "dedup-20261230-000001",
			createdAt: new Date().toISOString(),
			entries: [
				{
					id: "skill:corrupt",
					classification: "duplicate_capability",
					archivedRelativePath: "items/corrupt",
					sha256: "a".repeat(64),
					sizeBytes: 10,
					timestamp: new Date().toISOString(),
					reason: { zh: "x", en: "x" },
				},
			],
		}),
	);
	expect((await listArchives(agentDir)).map((a) => a.archiveId)).not.toContain("dedup-20261230-000001");
	await expect(restoreArchive(agentDir, "dedup-20261230-000001")).rejects.toMatchObject({
		code: "CORRUPT_ARCHIVE",
	});
});

it("P1 closures: skips .git/.venv/node_modules, filters drone-jev-bridge, and detects local_dir updates", async ({
	onTestFinished,
}) => {
	const { root, agentDir } = await makeSandbox(onTestFinished, "drone-p1-closures-");
	const agDir = join(root, "ag-plugins");
	const colabDir = join(agDir, "colab-monitor");
	const bridgeDir = join(agDir, "drone-jev-bridge");
	await Promise.all([
		mkdir(join(colabDir, ".git", "objects"), { recursive: true }),
		mkdir(join(colabDir, "server", ".venv", "lib"), { recursive: true }),
		mkdir(join(colabDir, "node_modules", "bigpkg"), { recursive: true }),
		mkdir(join(colabDir, "skills", "colab"), { recursive: true }),
		mkdir(bridgeDir, { recursive: true }),
	]);
	await writeFile(join(colabDir, "plugin.json"), JSON.stringify({ name: "colab-monitor", version: "0.7.1" }));
	await writeFile(join(colabDir, "skills", "colab", "SKILL.md"), "# Colab\n");
	const big = Buffer.alloc(1_500_000, 0x41);
	await writeFile(join(colabDir, ".git", "objects", "pack.bin"), big);
	await writeFile(join(colabDir, "server", ".venv", "lib", "libarrow.dylib"), big);
	await writeFile(join(colabDir, "node_modules", "bigpkg", "index.js"), big);
	await writeFile(
		join(bridgeDir, "plugin.json"),
		JSON.stringify({ name: "drone-jev-bridge", version: "0.1.0" }),
	);

	const scanned = await readSafeSourceTree(colabDir);
	expect(scanned.map((f) => f.relativePath).sort()).toEqual(["plugin.json", "skills/colab/SKILL.md"]);
	expect(
		(await discoverLocalAntigravityPlugins({ pluginsDir: agDir, agentDir })).map((d) => d.pluginId),
	).toEqual(["colab-monitor"]);

	const handlers = createPluginHandlers({
		agentDir,
		defaultCwd: agentDir,
		workspaceRoots: new Set([agentDir]),
		backend: {},
		emitEvent: vi.fn(),
	} as NshHostContext);
	const p1 = (await handlers["plugins.preview"]?.({ source: colabDir })) as PluginPreviewResult;
	const installed = (await handlers["plugins.install"]?.({
		source: colabDir,
		previewDigest: p1.previewDigest,
	})) as PluginsInstallResult;
	const before = (await handlers["plugins.checkUpdates"]?.({})) as PluginsCheckUpdatesResult;
	expect(before.items[0]).toMatchObject({
		installId: installed.installId,
		updateAvailable: false,
	});
	await writeFile(join(colabDir, "skills", "colab", "SKILL.md"), "# Colab v0.7.2\n");
	const after = (await handlers["plugins.checkUpdates"]?.({})) as PluginsCheckUpdatesResult;
	expect(after.items[0]).toMatchObject({ installId: installed.installId, updateAvailable: true });
	expect(after.items[0]?.latestCommit).not.toBe(installed.revision);
});

function makeSingleEntryTarGz(name: string, typeFlag: string, body = "x"): Buffer {
	const data = Buffer.from(body, "utf8");
	const hdr = Buffer.alloc(512, 0);
	hdr.write(name, 0, Math.min(100, Buffer.byteLength(name)), "utf8");
	hdr.write("0000644\0", 100, "ascii");
	hdr.write(`${data.length.toString(8).padStart(11, "0")}\0`, 124, "ascii");
	hdr.write("00000000000\0", 136, "ascii");
	hdr.fill(0x20, 148, 156);
	hdr[156] = typeFlag.charCodeAt(0);
	hdr.write("ustar\0", 257, "ascii");
	hdr.write("00", 263, "ascii");
	let sum = 0;
	for (const b of hdr) sum += b;
	hdr.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, "ascii");
	const pad = Buffer.alloc(Math.ceil(data.length / 512) * 512 - data.length, 0);
	return gzipSync(Buffer.concat([hdr, data, pad, Buffer.alloc(1024, 0)]));
}

it("P0-5 + P0-7 adversarial: rejects Windows drive-letter/symlink tar entries and forged manifest originalPath", async ({
	onTestFinished,
}) => {
	expect(() =>
		extractSkillsFromTarGz(makeSingleEntryTarGz("C:/skills/pubmed_database/SKILL.md", "0")),
	).toThrow(/Unsafe path|Path traversal/u);
	expect(() => extractSkillsFromTarGz(makeSingleEntryTarGz("skills/pubmed_database/link", "2"))).toThrow(
		/Forbidden tar entry type/u,
	);

	const { agentDir } = await makeSandbox(onTestFinished, "drone-p07-forged-orig-");
	const archId = "dedup-20261230-000002";
	const archDir = join(agentDir, "drone", "archive", archId);
	await mkdir(join(archDir, "items", "foo"), { recursive: true });
	await writeFile(join(archDir, "items", "foo", "SKILL.md"), "# ok\n");
	await writeFile(
		join(archDir, "manifest.json"),
		JSON.stringify({
			schemaVersion: 1,
			archiveId: archId,
			createdAt: new Date().toISOString(),
			entries: [
				{
					id: "skill:foo",
					classification: "duplicate_capability",
					originalPath: "/etc/passwd",
					archivedRelativePath: "items/foo",
					sha256: "a".repeat(64),
					sizeBytes: 5,
					timestamp: new Date().toISOString(),
					reason: { zh: "x", en: "x" },
				},
			],
		}),
	);
	expect((await listArchives(agentDir)).map((a) => a.archiveId)).not.toContain(archId);
	await expect(restoreArchive(agentDir, archId)).rejects.toMatchObject({ code: "INVALID_PATH" });
});
