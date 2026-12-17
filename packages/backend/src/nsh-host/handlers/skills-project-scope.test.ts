import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LoadedSkill, SlashCommandInfo } from "@drone/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createNshRouter } from "../router";
import type { NshHostContext, SkillCatalogEntry } from "../types";
import { sharedAgentSkillRoots } from "./skills";

const dirs: string[] = [];
afterEach(() => {
	vi.unstubAllEnvs();
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function skillFile(dir: string, body: string): string {
	mkdirSync(dir, { recursive: true });
	const path = join(dir, "SKILL.md");
	writeFileSync(path, body);
	return path;
}

function skill(name: string, path: string, source: string): LoadedSkill {
	return { name, description: "中文描述", scope: "user", source, path, disableModelInvocation: false };
}

function fixture() {
	const root = realpathSync.native(mkdtempSync(join(tmpdir(), "drone-skill-scope-")));
	dirs.push(root);
	vi.stubEnv("HOME", root);
	vi.stubEnv("USERPROFILE", root);
	const agentDir = join(root, "agent");
	const project = join(root, "project");
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(project, { recursive: true });
	const shared = skillFile(join(root, ".agents", "skills", "show-me"), "# Show me\nFull body\n");
	const thirdParty = skillFile(
		join(agentDir, "npm", "node_modules", "pi-demo", "skills", "demo"),
		"# Demo\n",
	);
	const host = skillFile(join(agentDir, "npm", "node_modules", "@gyoungwe", "pi-x", "skills", "x"), "# X\n");
	const rows = [
		skill("show-me", shared, "auto"),
		skill("demo", thirdParty, "npm:pi-demo"),
		skill("x", host, "npm:@gyoungwe/pi-x"),
	];
	const listSlashCommandsForCwd = vi.fn(
		async (): Promise<SlashCommandInfo[]> =>
			rows.map((s) => ({
				skill: s,
				name: s.name,
				description: s.description,
				source: "skill",
				supported: true,
			})),
	);
	const ctx: NshHostContext = {
		backend: {
			sessions: { listSlashCommandsForCwd } as never,
			projectTrust: Object.assign(Object.create(null), { read: () => ({ trusted: true }) }),
		},
		agentDir,
		defaultCwd: root,
		workspaceRoots: new Set([root]),
		extensionRoots: [],
		emitEvent: () => undefined,
	};
	return { root, agentDir, project, listSlashCommandsForCwd, router: createNshRouter(ctx) };
}

describe("settings.listSkills(cwd?) (Item #544 S1/S2)", () => {
	it("lists the given project's skills, reads ~/.agents/skills bodies and keeps third-party npm skills non-builtin", async () => {
		const { project, listSlashCommandsForCwd, router } = fixture();
		const rows = (await router.invoke("settings.listSkills", [project])) as SkillCatalogEntry[];
		expect(listSlashCommandsForCwd).toHaveBeenCalledWith(project);
		const byId = new Map(rows.map((row) => [row.id, row]));
		expect(byId.get("show-me")).toMatchObject({ detailMarkdown: "# Show me\nFull body\n", removable: false });
		expect(byId.get("demo")?.source).toBe("user");
		expect(byId.get("x")?.source).toBe("builtin");
		await expect(router.invoke("settings.listSkills", ["not/absolute"])).rejects.toMatchObject({
			code: "INVALID_PATH",
		});
	});

	it("blocks symlink escapes through .agents/skills and keeps shared skills non-removable even via traversal or symlinks", async () => {
		const root = realpathSync.native(mkdtempSync(join(tmpdir(), "drone-skill-escape-")));
		dirs.push(root);
		const outside = realpathSync.native(mkdtempSync(join(tmpdir(), "drone-skill-outside-")));
		dirs.push(outside);
		vi.stubEnv("HOME", root);
		vi.stubEnv("USERPROFILE", root);
		const agentDir = join(root, "agent");
		const project = join(root, "repo", "pkg");
		mkdirSync(join(agentDir, "skills"), { recursive: true });
		mkdirSync(join(root, "repo", ".git"), { recursive: true });
		mkdirSync(join(project, ".pi"), { recursive: true });
		const secretMd = skillFile(join(outside, "priv"), "# TOP SECRET");
		// Symlinked ancestor `.agents/skills` pointing outside must never widen allowedSkillRoots.
		mkdirSync(join(root, "repo", ".agents"), { recursive: true });
		symlinkSync(outside, join(root, "repo", ".agents", "skills"), "junction");
		// Symlinked `.pi/skills` pointing to `~/.agents/skills` must never make `~/.agents/skills` removable.
		const sharedSkill = skillFile(join(root, ".agents", "skills", "shared-one"), "# Shared body");
		symlinkSync(join(root, ".agents", "skills"), join(project, ".pi", "skills"), "junction");
		const traversalPath = join(agentDir, "skills", "..", "..", ".agents", "skills", "shared-one", "SKILL.md");

		const rows = [
			skill("escaped", secretMd, "auto"),
			skill("shared-one", sharedSkill, "auto"),
			skill("traversal-shared", traversalPath, "auto"),
		];
		const ctx: NshHostContext = {
			backend: {
				sessions: {
					listSlashCommandsForCwd: vi.fn(
						async (): Promise<SlashCommandInfo[]> =>
							rows.map((s) => ({
								skill: s,
								name: s.name,
								description: s.description,
								source: "skill",
								supported: true,
							})),
					),
				} as never,
				projectTrust: Object.assign(Object.create(null), { read: () => ({ trusted: true }) }),
			},
			agentDir,
			defaultCwd: project,
			workspaceRoots: new Set([project]),
			extensionRoots: [],
			emitEvent: () => undefined,
		};
		const listed = (await createNshRouter(ctx).invoke("settings.listSkills", [
			project,
		])) as SkillCatalogEntry[];
		const byId = new Map(listed.map((row) => [row.id, row]));
		expect(byId.get("escaped")).toMatchObject({ detailMarkdown: "中文描述", removable: false });
		expect(byId.get("shared-one")).toMatchObject({ detailMarkdown: "# Shared body", removable: false });
		expect(byId.get("traversal-shared")).toMatchObject({ removable: false });
	});
});

describe("sharedAgentSkillRoots", () => {
	it("adds ancestor .agents/skills up to the git root only for trusted projects", () => {
		const root = mkdtempSync(join(tmpdir(), "drone-agents-roots-"));
		dirs.push(root);
		const cwd = join(root, "repo", "pkg");
		mkdirSync(join(root, "repo", ".git"), { recursive: true });
		mkdirSync(cwd, { recursive: true });
		expect(sharedAgentSkillRoots({ cwd, projectTrusted: true }, "/home/u")).toEqual([
			join("/home/u", ".agents", "skills"),
			join(cwd, ".agents", "skills"),
			join(root, "repo", ".agents", "skills"),
		]);
		expect(sharedAgentSkillRoots({ cwd, projectTrusted: false }, "/home/u")).toEqual([
			join("/home/u", ".agents", "skills"),
		]);
	});
});
