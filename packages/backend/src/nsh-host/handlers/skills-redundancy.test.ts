import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { buildBuiltinPackManifest } from "../../plugins/command-index";
import { computePreviewDigest, PluginInstallTransactionManager } from "../../plugins/install-transaction";
import { getSciencePack } from "../../plugins/science-packs";
import { validateSourceTreeEntries } from "../../plugins/source-tree";
import type { NshHostContext } from "../types";
import { skillSettings } from "./skills";
import { createSkillInstaller } from "./skills-install";

const COMMIT_SHA = "1234567890abcdef1234567890abcdef12345678";
const publicDns = async () => ["93.184.216.34"];

async function makeCtx(onTestFinished: (fn: () => Promise<void> | void) => void) {
	const root = await mkdtemp(join(tmpdir(), "nsh-skill-red-"));
	const agentDir = join(root, "agent");
	const cwd = join(root, "project");
	await mkdir(join(agentDir, "skills"), { recursive: true });
	await mkdir(cwd, { recursive: true });
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	const reloadMcpSessions = vi.fn(async () => undefined);
	const ctx: NshHostContext = {
		backend: {
			sessions: {
				reloadMcpSessions,
				listSlashCommandsForCwd: vi.fn(async () => []),
			} as unknown as NonNullable<NshHostContext["backend"]["sessions"]>,
			projectTrust: {
				read: () => ({ trusted: true, fingerprint: "fp" }),
			} as unknown as NonNullable<NshHostContext["backend"]["projectTrust"]>,
		},
		agentDir,
		defaultCwd: cwd,
		workspaceRoots: new Set([cwd]),
		emitEvent: () => undefined,
	};
	return { agentDir, ctx, reloadMcpSessions };
}

function makeGitHubMock(files: Record<string, string>) {
	return vi.fn(async (rawUrl: string | URL | Request) => {
		const url = String(rawUrl);
		if (url.includes("/commits/")) return new Response(JSON.stringify({ sha: COMMIT_SHA }), { status: 200 });
		if (url.includes("/git/trees/")) {
			const tree = Object.entries(files).map(([path, body]) => ({
				path,
				type: "blob",
				mode: "100644",
				size: Buffer.byteLength(body),
			}));
			return new Response(JSON.stringify({ sha: COMMIT_SHA, tree, truncated: false }), { status: 200 });
		}
		for (const [path, body] of Object.entries(files)) {
			if (url.endsWith(`/${path}`)) return new Response(body, { status: 200 });
		}
		return new Response("Not found", { status: 404 });
	}) as unknown as typeof fetch;
}

async function seedGenomics(agentDir: string) {
	const genomics = getSciencePack("genomics");
	if (!genomics) throw new Error("missing genomics pack");
	const manifest = buildBuiltinPackManifest(genomics);
	const files = validateSourceTreeEntries(
		manifest.skills.map((s) => ({
			relativePath: `skills/${s.id}/SKILL.md`,
			content: Buffer.from(`---\nname: ${s.id}\n---\n# ${s.id}\n`),
		})),
	);
	await new PluginInstallTransactionManager(agentDir).install({
		manifest,
		files,
		scope: "global",
		expectedPreviewDigest: computePreviewDigest({ manifest, files, scope: "global" }),
	});
}

it("exposes skills.auditRedundancy, skills.archiveRedundant, and skills.restoreArchive with reload and strict validation", async ({
	onTestFinished,
}) => {
	const { agentDir, ctx, reloadMcpSessions } = await makeCtx(onTestFinished);
	await seedGenomics(agentDir);
	const skillsRoot = join(agentDir, "skills");
	await mkdir(join(skillsRoot, "alphagenome_single_variant_analysis"), { recursive: true });
	await writeFile(join(skillsRoot, "alphagenome_single_variant_analysis/SKILL.md"), "# Old AG\n");
	await writeFile(
		join(skillsRoot, "alphagenome_single_variant_analysis/.drone-source.json"),
		JSON.stringify({ version: 1, sourceUrl: "https://example.org" }),
	);
	await mkdir(join(skillsRoot, "ppt-master"), { recursive: true });
	await writeFile(join(skillsRoot, "ppt-master/SKILL.md"), "# Custom\n");

	const handlers = skillSettings(ctx);
	const audit = (await handlers["skills.auditRedundancy"]?.()) as {
		archivableItems: Array<{ id: string }>;
		protectedItems: Array<{ name: string }>;
		archives: unknown[];
	};
	expect(audit.archivableItems.map((i) => i.id)).toEqual(["skill:alphagenome_single_variant_analysis"]);
	expect(audit.protectedItems.map((i) => i.name)).toEqual(["ppt-master"]);
	expect(audit.archives).toEqual([]);

	// Reject prototype pollution / unknown keys / non-plain args
	const protoPayload = JSON.parse(
		'{"__proto__":{"polluted":true},"itemIds":["skill:alphagenome_single_variant_analysis"]}',
	);
	await expect(handlers["skills.archiveRedundant"]?.(protoPayload)).rejects.toMatchObject({
		code: "INVALID_ARGS",
	});
	await expect(handlers["skills.archiveRedundant"]?.({ itemIds: ["a"], extra: 1 })).rejects.toMatchObject({
		code: "INVALID_ARGS",
	});
	await expect(handlers["skills.auditRedundancy"]?.({ bad: true })).rejects.toMatchObject({
		code: "INVALID_ARGS",
	});
	await expect(
		handlers["skills.archiveRedundant"]?.({ itemIds: ["protected:ppt-master"] }),
	).rejects.toMatchObject({
		code: "PROTECTED_ITEM",
	});

	// Archive -> reload -> restore -> reload
	const archived = (await handlers["skills.archiveRedundant"]?.({
		itemIds: ["skill:alphagenome_single_variant_analysis"],
	})) as { archiveId: string };
	expect(reloadMcpSessions).toHaveBeenCalledTimes(1);
	expect(existsSync(join(skillsRoot, "alphagenome_single_variant_analysis"))).toBe(false);

	// Empty itemIds array on restore must be rejected rather than restoring everything
	await expect(
		handlers["skills.restoreArchive"]?.({ archiveId: archived.archiveId, itemIds: [] }),
	).rejects.toMatchObject({ code: "INVALID_ARGS" });

	const restored = (await handlers["skills.restoreArchive"]?.({ archiveId: archived.archiveId })) as {
		remainingCount: number;
	};
	expect(restored.remainingCount).toBe(0);
	expect(reloadMcpSessions).toHaveBeenCalledTimes(2);
	expect(await readFile(join(skillsRoot, "alphagenome_single_variant_analysis/SKILL.md"), "utf8")).toBe(
		"# Old AG\n",
	);
});

it("returns structured conflictAdvisory on skills-install for _ vs - slug and capability overlaps without silent overwrite", async ({
	onTestFinished,
}) => {
	const { agentDir, ctx } = await makeCtx(onTestFinished);
	const skillsRoot = join(agentDir, "skills");
	await mkdir(join(skillsRoot, "foo_bar"), { recursive: true });
	await writeFile(join(skillsRoot, "foo_bar/SKILL.md"), "# User foo_bar\n");
	await mkdir(join(skillsRoot, "clinvar_database"), { recursive: true });
	await writeFile(join(skillsRoot, "clinvar_database/SKILL.md"), "# Official ClinVar\n");

	const fetchFoo = makeGitHubMock({
		"skills/foo-bar/SKILL.md": "---\nname: foo-bar\ndescription: Colliding slug\n---\n# Foo\n",
	});
	const installerFoo = createSkillInstaller(ctx, { fetchImpl: fetchFoo, lookupImpl: publicDns });
	const previewFoo = await installerFoo.installSkill({ source: "org/repo@foo-bar", previewOnly: true });
	expect(previewFoo.conflictAdvisory).toMatchObject({
		existingId: "foo_bar",
		canonicalSlug: "foo-bar",
		recommendedAction: "install_alongside",
	});

	// Without overwrite, colliding slug does NOT write to disk silently
	const blockedFoo = await installerFoo.installSkill({ source: "org/repo@foo-bar", previewOnly: false });
	expect(blockedFoo.ok).toBe(false);
	expect(blockedFoo.conflictAdvisory?.existingId).toBe("foo_bar");
	expect(existsSync(join(skillsRoot, "foo-bar"))).toBe(false);
	expect(await readFile(join(skillsRoot, "foo_bar/SKILL.md"), "utf8")).toBe("# User foo_bar\n");

	const fetchClinvar = makeGitHubMock({
		"skills/clinvar-lookup/SKILL.md":
			"---\nname: clinvar-lookup\ndescription: ClinVar lookup\n---\n# ClinVar\n",
	});
	const previewClinvar = await createSkillInstaller(ctx, {
		fetchImpl: fetchClinvar,
		lookupImpl: publicDns,
	}).installSkill({
		source: "org/repo@clinvar-lookup",
		previewOnly: true,
	});
	expect(previewClinvar.conflictAdvisory).toMatchObject({
		existingId: "clinvar_database",
		canonicalSlug: "clinvar-lookup",
		recommendedAction: "keep_authoritative",
		capabilityFamily: "clinvar",
	});
});
