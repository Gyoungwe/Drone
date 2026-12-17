import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { SessionResourceService } from "../src/services/session-resources";
import { resolveSkillRepository } from "../src/services/skill-repository-url";

describe("research skill provenance", () => {
	it("exposes repository/path identity without product-level commit pins", async () => {
		const skillName = "nature-writing";
		const skillRelPath = "skills/nature-writing/SKILL.md";
		const service = new SessionResourceService({
			options: {},
			registry: {},
			sessionEngine: {},
			capabilityRuntimes: new Map(),
			mcp: {},
			projectLoader: {},
			requireSession: () =>
				({
					session: {
						resourceLoader: {
							getSkills: () => ({
								skills: [
									{
										name: skillName,
										description: "fixture",
										filePath: `/tmp/skills/research-packs/nature/${skillRelPath}`,
										sourceInfo: { source: "local", scope: "user" },
										disableModelInvocation: false,
									},
								],
								diagnostics: [],
							}),
							getExtensions: () => ({ extensions: [], errors: [] }),
							getAgentsFiles: () => ({
								agentsFiles: [
									{ path: "/home/u/.pi/agent/AGENTS.md", content: "global" },
									{ path: "/work/AGENTS.md", content: "parent" },
								],
							}),
							getSystemPromptSource: () => undefined,
							getAppendSystemPromptSources: () => [{ path: "/home/u/.pi/agent/APPEND_SYSTEM.md" }],
						},
						settingsManager: { isProjectTrusted: () => true },
					},
					cwd: "/work/project",
				}) as never,
			reapplyCapabilities: () => undefined,
			log: { info: () => undefined, warn: () => undefined },
		} as never);

		const resources = await service.getLoadedResources("session");
		expect(resources.skills[0]).toMatchObject({
			repository: "https://github.com/Yuan1z0825/nature-skills",
			repositoryPath: skillRelPath,
		});
		expect(resources.skills[0]).not.toHaveProperty("repositoryCommit");
		// 侧栏「项目说明」照 Pi 实际加载的说明文件列（全局 + 各级上级目录），不在界面另算一遍
		expect(resources.contextFiles).toEqual([
			{ path: "/home/u/.pi/agent/AGENTS.md" },
			{ path: "/work/AGENTS.md" },
		]);
		expect(resources).toMatchObject({
			cwd: "/work/project",
			projectTrusted: true,
			appendSystemPromptSources: ["/home/u/.pi/agent/APPEND_SYSTEM.md"],
		});
		expect(resources).not.toHaveProperty("systemPromptSource");
	});

	it("resolves provenance for both official research packs and userData repositories.json", () => {
		const root = mkdtempSync(join(tmpdir(), "drone-skill-provenance-"));
		try {
			const userDataDir = join(root, "AppData");
			const installRoot = join(userDataDir, "research-skills", "repositories", "custom-pack");
			const customFile = join(installRoot, "skills", "custom-bio", "SKILL.md");
			mkdirSync(join(installRoot, "skills", "custom-bio"), { recursive: true });
			writeFileSync(customFile, "# Custom Bio");
			writeFileSync(
				join(userDataDir, "research-skills", "repositories.json"),
				JSON.stringify({
					version: 1,
					repositories: [{ name: "custom-pack", source: "https://github.com/org/custom-bio", installRoot }],
				}),
			);

			expect(
				resolveSkillRepository(
					{
						name: "nature-writing",
						filePath: "/tmp/skills/research-packs/nature/skills/nature-writing/SKILL.md",
						source: "local",
					},
					{ homeDir: root, userDataDir },
				),
			).toEqual({
				repository: "https://github.com/Yuan1z0825/nature-skills",
				path: "skills/nature-writing/SKILL.md",
			});

			expect(
				resolveSkillRepository(
					{ name: "custom-bio", filePath: customFile, source: "local" },
					{ homeDir: root, userDataDir },
				),
			).toEqual({
				repository: "https://github.com/org/custom-bio",
				path: "skills/custom-bio/SKILL.md",
			});
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("reports duplicate tools with both package sources and keeps the first registration", async () => {
		const extensions = [
			{
				path: "/tmp/first-package/dist/index.mjs",
				sourceInfo: { source: "@example/first-package", scope: "user" },
				tools: new Map([["shared_status", {}]]),
				commands: new Map(),
				flags: new Map(),
				shortcuts: new Map(),
				hidden: false,
			},
			{
				path: "/tmp/second-package/dist/index.mjs",
				sourceInfo: { source: "@example/second-package", scope: "user" },
				tools: new Map([["shared_status", {}]]),
				commands: new Map(),
				flags: new Map(),
				shortcuts: new Map(),
				hidden: false,
			},
		];
		const service = new SessionResourceService({
			options: {},
			registry: {},
			sessionEngine: {},
			capabilityRuntimes: new Map(),
			mcp: {},
			projectLoader: {},
			requireSession: () =>
				({
					session: {
						resourceLoader: {
							getSkills: () => ({ skills: [], diagnostics: [] }),
							getExtensions: () => ({ extensions, errors: [] }),
							getAgentsFiles: () => ({ agentsFiles: [] }),
							getSystemPromptSource: () => undefined,
							getAppendSystemPromptSources: () => [],
						},
						settingsManager: { isProjectTrusted: () => false },
					},
				}) as never,
			reapplyCapabilities: () => undefined,
			log: { info: () => undefined, warn: () => undefined },
		} as never);

		const resources = await service.getLoadedResources("session");
		expect(resources.extensions.map((extension) => extension.source)).toEqual([
			"@example/first-package",
			"@example/second-package",
		]);
		expect(resources.skillDiagnostics).toContainEqual({
			type: "collision",
			message:
				'Tool "shared_status" is declared by @example/first-package and @example/second-package; keeping the first registration.',
			path: "/tmp/second-package/dist/index.mjs",
		});
	});
});
