import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { archiveRedundant } from "./redundancy-archive";
import { auditRedundancy, type RedundancyAuditItem } from "./redundancy-auditor";
import { resolveDedupTarget } from "./resource-proposal-whitelist-extra";

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

async function makeSandbox(onTestFinished: (fn: () => Promise<void> | void) => void, prefix: string) {
	const root = await mkdtemp(join(tmpdir(), prefix));
	const agentDir = join(root, "agent");
	await mkdir(join(agentDir, "skills"), { recursive: true });
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	return { root, agentDir };
}

async function seedActiveSkill(agentDir: string, name: string) {
	const dir = join(agentDir, "skills", name);
	await mkdir(dir, { recursive: true });
	await writeFile(join(dir, "SKILL.md"), `---\nname: ${name}\n---\n# Active ${name}\n`);
}

async function seedManagedSkill(dir: string, title: string) {
	const md = `# ${title}\n`;
	await mkdir(dir, { recursive: true });
	const lock = {
		version: 1,
		sourceUrl: "https://example.org",
		files: [{ path: "SKILL.md", sha256: sha256(md) }],
	};
	await Promise.all([
		writeFile(join(dir, "SKILL.md"), md),
		writeFile(join(dir, ".drone-source.json"), JSON.stringify(lock)),
	]);
}

function isBlockedByProtectedAsset(
	item: Pick<RedundancyAuditItem, "id" | "name" | "kind" | "relativePath">,
	protectedItems: readonly RedundancyAuditItem[],
): boolean {
	const rel = item.relativePath ?? "";
	return protectedItems.some((prot) => {
		const pRel = prot.relativePath ?? "";
		if (prot.id === item.id || (pRel && rel === pRel) || (!pRel && !rel && prot.name === item.name)) {
			return true;
		}
		if (!pRel || !rel) return false;
		if (pRel.startsWith(`${rel}/`)) return true;
		return (prot.kind !== "pack" || item.kind === "pack") && rel.startsWith(`${pRel}/`);
	});
}

it("C2-BLOCKER-1: mixed/protected pack roots emit kind=pack while protected leaves stay kind=skill", async ({
	onTestFinished,
}) => {
	const { agentDir } = await makeSandbox(onTestFinished, "drone-i702-r5-pack-kind-");
	await seedActiveSkill(agentDir, "clinvar_database");

	const packRoot = join(agentDir, "skills", "research-packs", "bioskills");
	const leafRel = "research-packs/bioskills/clinvar-lookup";
	const customRel = "research-packs/bioskills/custom-tool";
	await seedManagedSkill(join(agentDir, "skills", leafRel), "Managed ClinVar");
	await mkdir(join(agentDir, "skills", customRel), { recursive: true });
	await writeFile(join(agentDir, "skills", customRel, "SKILL.md"), "# User custom tool\n");
	await writeFile(join(packRoot, ".notes"), "lab notes\n");

	const unknownPackDir = join(agentDir, "skills", "research-packs", "my-custom-pack");
	await mkdir(join(unknownPackDir, "my-skill"), { recursive: true });
	await writeFile(join(unknownPackDir, "my-skill", "SKILL.md"), "# Custom pack skill\n");

	const report = auditRedundancy(agentDir);
	const packProt = report.protectedItems.find((i) => i.id === "protected:research-packs/bioskills");
	const customLeafProt = report.protectedItems.find((i) => i.id === `protected:${customRel}`);
	const unknownPackProt = report.protectedItems.find(
		(i) => i.id === "protected:research-packs/my-custom-pack",
	);
	const archivableLeaf = report.archivableItems.find((i) => i.id === `skill:${leafRel}`);

	expect(packProt).toMatchObject({
		id: "protected:research-packs/bioskills",
		kind: "pack",
		classification: "user_authored_protected",
		relativePath: "research-packs/bioskills",
	});
	expect(customLeafProt).toMatchObject({
		id: `protected:${customRel}`,
		kind: "skill",
		classification: "user_authored_protected",
		relativePath: customRel,
	});
	expect(unknownPackProt).toMatchObject({
		id: "protected:research-packs/my-custom-pack",
		kind: "pack",
		classification: "user_authored_protected",
	});
	expect(archivableLeaf).toMatchObject({
		id: `skill:${leafRel}`,
		kind: "skill",
		archivable: true,
		relativePath: leafRel,
	});

	expect(archivableLeaf && isBlockedByProtectedAsset(archivableLeaf, report.protectedItems)).toBe(false);
	expect(
		isBlockedByProtectedAsset(
			{
				id: `skill:${customRel}/nested`,
				name: "nested",
				kind: "skill",
				relativePath: `${customRel}/nested`,
			},
			report.protectedItems,
		),
	).toBe(true);

	expect(resolveDedupTarget(agentDir, "dedup_archive", `dedup:skill:${leafRel}`)).toMatchObject({
		ok: true,
	});
	expect(resolveDedupTarget(agentDir, "dedup_archive", "dedup:pack:research-packs/bioskills")).toMatchObject({
		ok: false,
		code: "UNTRUSTED_PROPOSAL_TARGET",
	});

	await expect(archiveRedundant(agentDir, ["pack:research-packs/bioskills"])).rejects.toMatchObject({
		code: "PROTECTED_ITEM",
	});
	const res = await archiveRedundant(agentDir, [`skill:${leafRel}`]);
	expect(res.archived.map((e) => e.id)).toEqual([`skill:${leafRel}`]);
	expect(existsSync(join(agentDir, "skills", leafRel))).toBe(false);
	expect(existsSync(join(agentDir, "skills", customRel, "SKILL.md"))).toBe(true);
});

it("C2-BLOCKER-1: pack-root symlink emits kind=pack and system_symlink_protected", async ({
	onTestFinished,
}) => {
	const { root, agentDir } = await makeSandbox(onTestFinished, "drone-i702-r5-symlink-pack-");
	const externalPack = join(root, "external-pack");
	const packsRoot = join(agentDir, "skills", "research-packs");
	await Promise.all([
		mkdir(join(externalPack, "leaf"), { recursive: true }),
		mkdir(packsRoot, { recursive: true }),
	]);
	await writeFile(join(externalPack, "leaf", "SKILL.md"), "# External leaf\n");
	await symlink(
		externalPack,
		join(packsRoot, "linked-pack"),
		process.platform === "win32" ? "junction" : "dir",
	);

	const report = auditRedundancy(agentDir);
	const symPack = report.protectedItems.find((i) => i.id === "symlink:research-packs/linked-pack");
	expect(symPack).toMatchObject({
		id: "symlink:research-packs/linked-pack",
		name: "linked-pack",
		kind: "pack",
		classification: "system_symlink_protected",
		relativePath: "research-packs/linked-pack",
	});
});

it("C2-OBS-1: nested protected skill does not collide by bare name with archivable top-level skill", async ({
	onTestFinished,
}) => {
	const { agentDir } = await makeSandbox(onTestFinished, "drone-i702-r5-obs1-");
	await seedActiveSkill(agentDir, "alphagenome_model");
	await seedManagedSkill(join(agentDir, "skills", "alphagenome"), "Legacy AlphaGenome");

	const nestedRel = "research-packs/scientific/skills/alphagenome";
	await mkdir(join(agentDir, "skills", nestedRel), { recursive: true });
	await writeFile(join(agentDir, "skills", nestedRel, "SKILL.md"), "# User-modified nested alphagenome\n");

	const report = auditRedundancy(agentDir);
	expect(report.archivableItems.some((i) => i.id === "skill:alphagenome")).toBe(true);
	expect(report.protectedItems).toContainEqual(
		expect.objectContaining({
			id: `protected:${nestedRel}`,
			name: "alphagenome",
			kind: "skill",
			relativePath: nestedRel,
		}),
	);

	expect(resolveDedupTarget(agentDir, "dedup_archive", "dedup:skill:alphagenome")).toMatchObject({
		ok: true,
	});
	expect(resolveDedupTarget(agentDir, "dedup_archive", `dedup:skill:${nestedRel}`)).toMatchObject({
		ok: false,
		code: "UNTRUSTED_PROPOSAL_TARGET",
	});

	await expect(archiveRedundant(agentDir, [`skill:${nestedRel}`])).rejects.toMatchObject({
		code: "PROTECTED_ITEM",
	});
	await expect(archiveRedundant(agentDir, [`protected:${nestedRel}`])).rejects.toMatchObject({
		code: "PROTECTED_ITEM",
	});

	const archived = await archiveRedundant(agentDir, ["skill:alphagenome"]);
	expect(archived.archived.map((e) => e.id)).toEqual(["skill:alphagenome"]);
	expect(existsSync(join(agentDir, "skills", "alphagenome"))).toBe(false);
	expect(existsSync(join(agentDir, "skills", nestedRel, "SKILL.md"))).toBe(true);
});
