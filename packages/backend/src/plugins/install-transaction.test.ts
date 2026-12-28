import { existsSync } from "node:fs";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { buildBuiltinPackManifest } from "./command-index";
import { makeComponentKey } from "./component-owners";
import { computePreviewDigest, PluginInstallTransactionManager } from "./install-transaction";
import { parsePluginManifestFromTree } from "./manifest";
import { getSciencePack } from "./science-packs";
import { validateSourceTreeEntries } from "./source-tree";

function mustGetPack(id: string) {
	const pack = getSciencePack(id);
	if (!pack) throw new Error(`Missing builtin pack: ${id}`);
	return pack;
}

it("enforces previewDigest verification and rejects drifted digests", async ({ onTestFinished }) => {
	const root = await mkdtemp(join(tmpdir(), "drone-tx-digest-"));
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	const tx = new PluginInstallTransactionManager(root);
	const manifest = buildBuiltinPackManifest(mustGetPack("literature"));

	await expect(
		tx.install({
			manifest,
			files: [],
			scope: "global",
			expectedPreviewDigest: "0".repeat(64),
		}),
	).rejects.toMatchObject({ code: "PREVIEW_DIGEST_MISMATCH" });
	expect(tx.store.read().plugins).toHaveLength(0);
});

it("rolls back staging and revision directories when commit fails", async ({ onTestFinished }) => {
	const root = await mkdtemp(join(tmpdir(), "drone-tx-rollback-"));
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	const tx = new PluginInstallTransactionManager(root);
	const files = validateSourceTreeEntries([
		{ relativePath: "plugin.json", content: Buffer.from(JSON.stringify({ name: "demo-pack" })) },
		{ relativePath: "skills/s1/SKILL.md", content: Buffer.from("# S1\n") },
	]);
	const manifest = parsePluginManifestFromTree({
		sourceKind: "local_dir",
		sourceKey: "local:/demo",
		files,
	});
	const digest = computePreviewDigest({ manifest, files, scope: "global" });

	await expect(
		tx.install(
			{ manifest, files, scope: "global", expectedPreviewDigest: digest },
			{
				beforeCommit: () => {
					throw new Error("simulated crash before registry write");
				},
			},
		),
	).rejects.toThrow("simulated crash");

	expect(tx.store.read().plugins).toHaveLength(0);
	if (existsSync(tx.stagingRoot)) {
		expect(await readdir(tx.stagingRoot)).toEqual([]);
	}
});

it("preserves shared components and pre-existing user components on uninstall", async ({
	onTestFinished,
}) => {
	const root = await mkdtemp(join(tmpdir(), "drone-tx-shared-"));
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	const tx = new PluginInstallTransactionManager(root);

	const genManifest = buildBuiltinPackManifest(mustGetPack("genomics"));
	const compManifest = buildBuiltinPackManifest(mustGetPack("compute"));
	const genDigest = computePreviewDigest({ manifest: genManifest, files: [], scope: "global" });
	const compDigest = computePreviewDigest({ manifest: compManifest, files: [], scope: "global" });

	const preExisting = new Set([makeComponentKey("skill", "uv")]);
	const genRes = await tx.install({
		manifest: genManifest,
		files: [],
		scope: "global",
		expectedPreviewDigest: genDigest,
	});
	const compRes = await tx.install({
		manifest: compManifest,
		files: [],
		scope: "global",
		expectedPreviewDigest: compDigest,
		preExistingUserComponents: preExisting,
	});

	const removeGen = await tx.remove(genRes.record.installId);
	expect(removeGen.retainedSharedComponents).toContain("view:dataset");
	expect(removeGen.retainedSharedComponents).toContain("mcp:curated_dataset_viewer");
	expect(removeGen.removedComponents).toContain("skill:clinvar_database");

	const removeComp = await tx.remove(compRes.record.installId);
	expect(removeComp.removedComponents).toContain("view:dataset");
	expect(removeComp.removedComponents).toContain("mcp:curated_dataset_viewer");
	expect(removeComp.retainedSharedComponents).toContain("skill:uv");
	expect(removeComp.removedComponents).not.toContain("skill:uv");
});

it("reconciles componentOwners on plugin update by dropping removed components", async ({
	onTestFinished,
}) => {
	const root = await mkdtemp(join(tmpdir(), "drone-tx-update-owners-"));
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	const tx = new PluginInstallTransactionManager(root);

	const v1Files = validateSourceTreeEntries([
		{ relativePath: "plugin.json", content: Buffer.from(JSON.stringify({ name: "evo", version: "1.0.0" })) },
		{ relativePath: "skills/s1/SKILL.md", content: Buffer.from("# S1\n") },
		{ relativePath: "skills/s2/SKILL.md", content: Buffer.from("# S2\n") },
	]);
	const v1Manifest = parsePluginManifestFromTree({
		sourceKind: "local_dir",
		sourceKey: "local:/evo",
		files: v1Files,
	});
	const v1Res = await tx.install({
		manifest: v1Manifest,
		files: v1Files,
		scope: "global",
		expectedPreviewDigest: computePreviewDigest({ manifest: v1Manifest, files: v1Files, scope: "global" }),
	});
	expect(tx.store.read().componentOwners["skill:s2"]?.owners).toEqual([v1Res.record.installId]);

	const v2Files = validateSourceTreeEntries([
		{ relativePath: "plugin.json", content: Buffer.from(JSON.stringify({ name: "evo", version: "2.0.0" })) },
		{ relativePath: "skills/s1/SKILL.md", content: Buffer.from("# S1 v2\n") },
	]);
	const v2Manifest = parsePluginManifestFromTree({
		sourceKind: "local_dir",
		sourceKey: "local:/evo",
		files: v2Files,
	});
	await tx.install({
		manifest: v2Manifest,
		files: v2Files,
		scope: "global",
		installId: v1Res.record.installId,
		expectedPreviewDigest: computePreviewDigest({ manifest: v2Manifest, files: v2Files, scope: "global" }),
	});
	expect(tx.store.read().componentOwners["skill:s2"]).toBeUndefined();
	expect(tx.store.read().componentOwners["skill:s1"]?.owners).toEqual([v1Res.record.installId]);
});
