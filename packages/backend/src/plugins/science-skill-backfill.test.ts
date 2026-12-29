import { mkdir, mkdtemp, readFile, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { createNshRouter } from "../nsh-host/router";
import type { NshHostContext } from "../nsh-host/types";
import {
	backfillBuiltinScienceSkillNotices,
	buildBuiltinPackManifest,
	getSciencePack,
	makeComponentKey,
	PluginRegistryStore,
} from "./index";

const MARKER = "<!-- drone-host-managed-credentials -->";
const LEGACY_SKILL_MD = [
	"---",
	"name: literature-search-openalex",
	"description: Search OpenAlex",
	"---",
	"# OpenAlex",
	"Configure your key in `~/.env` following the safe credentials protocol.",
	"",
].join("\n");

async function makeSandbox(onTestFinished: (fn: () => Promise<void> | void) => void) {
	const root = await mkdtemp(join(tmpdir(), "drone-science-backfill-"));
	const agentDir = join(root, "agent");
	const cwd = join(root, "project");
	await mkdir(agentDir, { recursive: true });
	await mkdir(cwd, { recursive: true });
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	return { root, agentDir, cwd };
}

function seedInstalledLiterature(
	agentDir: string,
	opts?: { enabled?: boolean; managedByDrone?: boolean; disabledSkillIds?: string[] },
) {
	const pack = getSciencePack("literature");
	if (!pack) throw new Error("missing builtin literature pack");
	const manifest = buildBuiltinPackManifest(pack);
	const store = new PluginRegistryStore(agentDir);
	const installId = "builtin-literature-global";
	const activeRevision = "rev0001";
	const managed = opts?.managedByDrone ?? true;
	const owners = Object.fromEntries(
		manifest.skills.map((s) => {
			const key = makeComponentKey("skill", s.id);
			return [
				key,
				{ key, kind: "skill" as const, componentId: s.id, owners: [installId], managedByDrone: managed },
			];
		}),
	);
	store.writeLocked({
		plugins: [
			{
				installId,
				pluginKey: manifest.pluginKey,
				sourceKey: manifest.sourceKey,
				sourceKind: "builtin_pack",
				revision: activeRevision,
				activeRevision,
				scope: "global",
				enabled: opts?.enabled ?? true,
				disabledProjects: [],
				disabledSkillIds: opts?.disabledSkillIds ?? [],
				installedAt: new Date(0).toISOString(),
				updatedAt: new Date(0).toISOString(),
				manifest,
			},
		],
		componentOwners: owners,
	});
	return { store, installId, activeRevision };
}

it("idempotently backfills missing marker in revision + projected SKILL.md with zero writes on repeat", async ({
	onTestFinished,
}) => {
	const { agentDir } = await makeSandbox(onTestFinished);
	const { store, installId, activeRevision } = seedInstalledLiterature(agentDir);
	const skillId = "literature_search_openalex";
	const revSkillDir = join(store.rootDir, installId, "revisions", activeRevision, "skills", skillId);
	const projSkillDir = join(agentDir, "skills", skillId);
	await mkdir(revSkillDir, { recursive: true });
	await mkdir(projSkillDir, { recursive: true });
	const revMd = join(revSkillDir, "SKILL.md");
	const projMd = join(projSkillDir, "SKILL.md");
	await writeFile(revMd, LEGACY_SKILL_MD, "utf8");
	await writeFile(projMd, LEGACY_SKILL_MD, "utf8");

	const first = await backfillBuiltinScienceSkillNotices(agentDir);
	expect(first.skippedUnsafe).toEqual([]);
	expect(first.updated).toHaveLength(2);
	const revContent = await readFile(revMd, "utf8");
	const projContent = await readFile(projMd, "utf8");
	expect(revContent).toContain(MARKER);
	expect(projContent).toContain(MARKER);
	expect(revContent.startsWith("---\nname: literature-search-openalex\n")).toBe(true);

	// Freeze mtimes and verify second run performs zero writes.
	const fixedTime = new Date("2025-01-01T00:00:00.000Z");
	await utimes(revMd, fixedTime, fixedTime);
	await utimes(projMd, fixedTime, fixedTime);
	const revBefore = (await stat(revMd)).mtimeMs;
	const projBefore = (await stat(projMd)).mtimeMs;

	const second = await backfillBuiltinScienceSkillNotices(agentDir);
	expect(second.updated).toEqual([]);
	expect(second.skippedUnsafe).toEqual([]);
	expect((await stat(revMd)).mtimeMs).toBe(revBefore);
	expect((await stat(projMd)).mtimeMs).toBe(projBefore);
});

it("refuses symlink escape in both revision and projection directories without touching outside files", async ({
	onTestFinished,
}) => {
	const { root, agentDir } = await makeSandbox(onTestFinished);
	const { store, installId, activeRevision } = seedInstalledLiterature(agentDir);
	const skillId = "literature_search_openalex";
	const outsideDir = join(root, "outside");
	await mkdir(outsideDir, { recursive: true });
	const outsideFile = join(outsideDir, "SKILL.md");
	await writeFile(outsideFile, LEGACY_SKILL_MD, "utf8");

	// Revision SKILL.md symlink pointing outside plugins root
	const revSkillDir = join(store.rootDir, installId, "revisions", activeRevision, "skills", skillId);
	await mkdir(revSkillDir, { recursive: true });
	await symlink(outsideFile, join(revSkillDir, "SKILL.md"));

	// Projection skill directory symlink pointing outside skills root
	await mkdir(join(agentDir, "skills"), { recursive: true });
	await symlink(outsideDir, join(agentDir, "skills", skillId));

	const res = await backfillBuiltinScienceSkillNotices(agentDir);
	expect(res.updated).toEqual([]);
	expect(res.skippedUnsafe).toHaveLength(2);
	expect(await readFile(outsideFile, "utf8")).toBe(LEGACY_SKILL_MD);
});

it("supports safe in-root projection symlink and skips disabled packs or unmanaged skills", async ({
	onTestFinished,
}) => {
	const { agentDir } = await makeSandbox(onTestFinished);
	const { store, installId, activeRevision } = seedInstalledLiterature(agentDir);
	const skillId = "literature_search_openalex";
	const revSkillDir = join(store.rootDir, installId, "revisions", activeRevision, "skills", skillId);
	await mkdir(revSkillDir, { recursive: true });
	const revMd = join(revSkillDir, "SKILL.md");
	await writeFile(revMd, LEGACY_SKILL_MD, "utf8");
	await mkdir(join(agentDir, "skills"), { recursive: true });
	await symlink(revSkillDir, join(agentDir, "skills", skillId));

	const res = await backfillBuiltinScienceSkillNotices(agentDir);
	expect(res.skippedUnsafe).toEqual([]);
	expect(res.updated).toHaveLength(1);
	expect(await readFile(join(agentDir, "skills", skillId, "SKILL.md"), "utf8")).toContain(MARKER);

	// Disabled pack should never be rewritten.
	const { agentDir: disabledAgent } = await makeSandbox(onTestFinished);
	const {
		store: dStore,
		installId: dId,
		activeRevision: dRev,
	} = seedInstalledLiterature(disabledAgent, {
		enabled: false,
	});
	const dDir = join(dStore.rootDir, dId, "revisions", dRev, "skills", skillId);
	await mkdir(dDir, { recursive: true });
	await writeFile(join(dDir, "SKILL.md"), LEGACY_SKILL_MD, "utf8");
	const disabledRes = await backfillBuiltinScienceSkillNotices(disabledAgent);
	expect(disabledRes.updated).toEqual([]);
	expect(await readFile(join(dDir, "SKILL.md"), "utf8")).toBe(LEGACY_SKILL_MD);
});

it("triggers debounced backfill automatically via plugins.list for legacy installed packs", async ({
	onTestFinished,
}) => {
	const { root, agentDir, cwd } = await makeSandbox(onTestFinished);
	const { store, installId, activeRevision } = seedInstalledLiterature(agentDir);
	const skillId = "literature_search_openalex";
	const revDir = join(store.rootDir, installId, "revisions", activeRevision, "skills", skillId);
	const projDir = join(agentDir, "skills", skillId);
	await mkdir(revDir, { recursive: true });
	await mkdir(projDir, { recursive: true });
	await writeFile(join(revDir, "SKILL.md"), LEGACY_SKILL_MD, "utf8");
	await writeFile(join(projDir, "SKILL.md"), LEGACY_SKILL_MD, "utf8");

	const ctx: NshHostContext = {
		backend: { projectTrust: { read: () => ({ trusted: true }) } as never },
		agentDir,
		defaultCwd: cwd,
		workspaceRoots: new Set([root]),
		emitEvent: () => undefined,
	};
	const router = createNshRouter(ctx);
	await router.invoke("plugins.list", [{ cwd }]);

	expect(await readFile(join(revDir, "SKILL.md"), "utf8")).toContain(MARKER);
	expect(await readFile(join(projDir, "SKILL.md"), "utf8")).toContain(MARKER);
});

it("blocks intra-root cross-skill symlink and dangling symlink without modifying target files", async ({
	onTestFinished,
}) => {
	const { root, agentDir } = await makeSandbox(onTestFinished);
	const skillId = "literature_search_openalex";

	// Intra-root symlink pointing to an unmanaged user skill in the same skills root
	const { store, installId, activeRevision } = seedInstalledLiterature(agentDir);
	const revDir = join(store.rootDir, installId, "revisions", activeRevision, "skills", skillId);
	await mkdir(revDir, { recursive: true });
	const unmanagedDir = join(agentDir, "skills", "unmanaged_user_skill");
	await mkdir(unmanagedDir, { recursive: true });
	const unmanagedMd = join(unmanagedDir, "SKILL.md");
	await writeFile(unmanagedMd, LEGACY_SKILL_MD, "utf8");
	await mkdir(join(agentDir, "skills", skillId), { recursive: true });
	await symlink(unmanagedMd, join(agentDir, "skills", skillId, "SKILL.md"));

	const res1 = await backfillBuiltinScienceSkillNotices(agentDir);
	expect(res1.updated).toEqual([]);
	expect(res1.skippedUnsafe).toHaveLength(1);
	expect(await readFile(unmanagedMd, "utf8")).toBe(LEGACY_SKILL_MD);

	// Dangling symlink in revision directory is safely skipped
	const { agentDir: agentDir3 } = await makeSandbox(onTestFinished);
	const { store: s3, installId: id3, activeRevision: rev3 } = seedInstalledLiterature(agentDir3);
	const dRevDir = join(s3.rootDir, id3, "revisions", rev3, "skills", skillId);
	await mkdir(dRevDir, { recursive: true });
	await symlink(join(root, "does-not-exist", "SKILL.md"), join(dRevDir, "SKILL.md"));
	const res3 = await backfillBuiltinScienceSkillNotices(agentDir3);
	expect(res3.updated).toEqual([]);
	expect(res3.skippedUnsafe).toHaveLength(1);
});

it("blocks intermediate parent-dir symlink escape on project-scoped projection root", async ({
	onTestFinished,
}) => {
	const skillId = "literature_search_openalex";
	const { root, agentDir } = await makeSandbox(onTestFinished);
	const outsideVictim = join(root, "outside-victim");
	await mkdir(join(outsideVictim, "skills", skillId), { recursive: true });
	const victimMd = join(outsideVictim, "skills", skillId, "SKILL.md");
	await writeFile(victimMd, LEGACY_SKILL_MD, "utf8");
	const projectDir = join(root, "proj");
	await mkdir(projectDir, { recursive: true });
	await symlink(outsideVictim, join(projectDir, ".pi"));

	const pack = getSciencePack("literature");
	if (!pack) throw new Error("missing pack");
	const manifest = buildBuiltinPackManifest(pack);
	new PluginRegistryStore(agentDir).writeLocked({
		plugins: [
			{
				installId: "builtin-lit-proj",
				pluginKey: manifest.pluginKey,
				sourceKey: manifest.sourceKey,
				sourceKind: "builtin_pack",
				revision: "rev1",
				activeRevision: "rev1",
				scope: "project",
				projectCwd: projectDir,
				enabled: true,
				disabledProjects: [],
				disabledSkillIds: [],
				installedAt: new Date(0).toISOString(),
				updatedAt: new Date(0).toISOString(),
				manifest,
			},
		],
		componentOwners: {
			[makeComponentKey("skill", skillId)]: {
				key: makeComponentKey("skill", skillId),
				kind: "skill",
				componentId: skillId,
				owners: ["builtin-lit-proj"],
				managedByDrone: true,
			},
		},
	});

	const res = await backfillBuiltinScienceSkillNotices(agentDir);
	expect(res.updated).toEqual([]);
	expect(res.skippedUnsafe).toHaveLength(1);
	expect(await readFile(victimMd, "utf8")).toBe(LEGACY_SKILL_MD);
});
