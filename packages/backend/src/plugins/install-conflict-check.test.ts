import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { makeComponentKey } from "./component-owners";
import { canonicalizeSkillSlug, detectSkillInstallConflict } from "./install-conflict-check";
import { computePreviewDigest, PluginInstallTransactionManager } from "./install-transaction";
import { parsePluginManifestFromTree } from "./manifest";
import { validateSourceTreeEntries } from "./source-tree";

it("normalizes underscore and hyphen slugs to the same canonical key", () => {
	expect(canonicalizeSkillSlug("foo_bar")).toBe("foo-bar");
	expect(canonicalizeSkillSlug("foo-bar")).toBe("foo-bar");
	expect(canonicalizeSkillSlug("  ClinVar__Database  ")).toBe("clinvar-database");
});

it("detects _ vs - slug collisions and authoritative capability family overlaps", async ({
	onTestFinished,
}) => {
	const root = await mkdtemp(join(tmpdir(), "drone-conflict-"));
	const skillsRoot = join(root, "skills");
	await mkdir(join(skillsRoot, "foo_bar"), { recursive: true });
	await mkdir(join(skillsRoot, "clinvar_database"), { recursive: true });
	onTestFinished(() => rm(root, { recursive: true, force: true }));

	const owners = {
		[makeComponentKey("skill", "clinvar_database")]: {
			key: makeComponentKey("skill", "clinvar_database"),
			kind: "skill" as const,
			componentId: "clinvar_database",
			owners: ["builtin:genomics"],
			managedByDrone: true,
		},
	};

	const slugConflict = detectSkillInstallConflict({ slug: "foo-bar", skillsRoot, componentOwners: owners });
	expect(slugConflict).toMatchObject({
		existingId: "foo_bar",
		existingOwner: "user",
		canonicalSlug: "foo-bar",
		recommendedAction: "install_alongside",
	});

	const authSlugConflict = detectSkillInstallConflict({
		slug: "clinvar-database",
		skillsRoot,
		componentOwners: owners,
	});
	expect(authSlugConflict).toMatchObject({
		existingId: "clinvar_database",
		existingOwner: "builtin:genomics",
		canonicalSlug: "clinvar-database",
		recommendedAction: "keep_authoritative",
	});

	const capConflict = detectSkillInstallConflict({
		slug: "clinvar-lookup",
		skillsRoot,
		componentOwners: owners,
	});
	expect(capConflict).toMatchObject({
		existingId: "clinvar_database",
		existingOwner: "builtin:genomics",
		canonicalSlug: "clinvar-lookup",
		capabilityFamily: "clinvar",
		recommendedAction: "keep_authoritative",
	});
});

it("surfaces conflictAdvisories in PluginInstallTransactionManager and protects colliding user skills", async ({
	onTestFinished,
}) => {
	const root = await mkdtemp(join(tmpdir(), "drone-tx-conflict-"));
	const skillsRoot = join(root, "skills");
	await mkdir(join(skillsRoot, "custom_tool"), { recursive: true });
	await writeFile(join(skillsRoot, "custom_tool", "SKILL.md"), "# User custom_tool\n");
	await mkdir(join(skillsRoot, "clinvar_database"), { recursive: true });
	await writeFile(join(skillsRoot, "clinvar_database", "SKILL.md"), "# Authoritative\n");
	onTestFinished(() => rm(root, { recursive: true, force: true }));

	const tx = new PluginInstallTransactionManager(root);
	const files = validateSourceTreeEntries([
		{ relativePath: "plugin.json", content: Buffer.from(JSON.stringify({ name: "third-party" })) },
		{ relativePath: "skills/custom-tool/SKILL.md", content: Buffer.from("# Third-party custom-tool\n") },
		{ relativePath: "skills/clinvar-lookup/SKILL.md", content: Buffer.from("# ClinVar lookup\n") },
	]);
	const manifest = parsePluginManifestFromTree({
		sourceKind: "local_dir",
		sourceKey: "local:/third-party",
		files,
	});
	const outcome = await tx.install({
		manifest,
		files,
		scope: "global",
		expectedPreviewDigest: computePreviewDigest({ manifest, files, scope: "global" }),
	});

	expect(outcome.conflictAdvisories).toHaveLength(2);
	expect(outcome.conflictAdvisories).toEqual(
		expect.arrayContaining([
			expect.objectContaining({
				existingId: "custom_tool",
				canonicalSlug: "custom-tool",
				existingOwner: "user",
			}),
			expect.objectContaining({
				existingId: "clinvar_database",
				canonicalSlug: "clinvar-lookup",
				recommendedAction: "keep_authoritative",
			}),
		]),
	);
	expect(await readFile(join(skillsRoot, "custom_tool", "SKILL.md"), "utf8")).toBe("# User custom_tool\n");
	expect(tx.store.read().componentOwners["skill:custom-tool"]?.managedByDrone).toBe(false);
});

it("detects symlinked skills as conflicts without following them and ignores empty slugs", async ({
	onTestFinished,
}) => {
	const root = await mkdtemp(join(tmpdir(), "drone-conflict-sym-"));
	const skillsRoot = join(root, "skills");
	const extTarget = join(root, "ext-skill");
	await mkdir(skillsRoot, { recursive: true });
	await mkdir(extTarget, { recursive: true });
	await symlink(
		extTarget,
		join(skillsRoot, "clinvar_database"),
		process.platform === "win32" ? "junction" : undefined,
	);
	onTestFinished(() => rm(root, { recursive: true, force: true }));

	expect(detectSkillInstallConflict({ slug: "---", skillsRoot })).toBeUndefined();
	const adv = detectSkillInstallConflict({ slug: "clinvar-database", skillsRoot });
	expect(adv).toMatchObject({
		existingId: "clinvar_database",
		existingOwner: "symlink",
		canonicalSlug: "clinvar-database",
		recommendedAction: "keep_authoritative",
	});
});
