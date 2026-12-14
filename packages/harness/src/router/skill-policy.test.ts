import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, Skill } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import type { IndexedEntry } from "./classify.ts";
import type { RouterConfig } from "./config.ts";
import { rankSkills } from "./expand.ts";
import { isUnderDir } from "./live-skills.ts";
import { createRouterState } from "./router.ts";
import { allowedLiveSkills, isAllowedSkillLocation } from "./skill-policy.ts";
import { nodePollWatcher } from "./watch.ts";

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeSkill(name: string, filePath: string, sourceInfo: Skill["sourceInfo"]): Skill {
	return {
		name,
		description: `${name} description`,
		filePath,
		baseDir: join(filePath, ".."),
		sourceInfo,
		disableModelInvocation: false,
	};
}

function makeSkillEntry(
	name: string,
	description: string,
	brief: string,
	domainSource: "rule" | "declared",
	origin: string,
	scope: "project" | "user",
): IndexedEntry {
	return {
		key: `skill:${name}`,
		kind: "skill",
		name,
		description,
		brief,
		domain: "research-planning",
		domainSource,
		origin,
		scope,
		tools: [],
		fingerprint: `fp-${name}`,
	};
}

function buildAncestorFixture() {
	const root = mkdtempSync(join(tmpdir(), "drone-ancestor-skills-"));
	dirs.push(root);
	const parentSkill = join(root, ".agents", "skills", "improve-animations", "SKILL.md");
	const projectDir = join(root, "projects", "liver-fibrosis");
	const projectSkill = join(projectDir, ".agents", "skills", "local-protocol", "SKILL.md");
	const agentDir = join(root, "agent");
	const homeDir = join(root, "home");
	const userSkill = join(agentDir, "skills", "user-helper", "SKILL.md");
	const bundledSkill = join(root, "ext", "@gyoungwe", "drone-harness", "skills", "main-delegate", "SKILL.md");

	for (const [name, p] of [
		["improve-animations", parentSkill],
		["local-protocol", projectSkill],
		["user-helper", userSkill],
		["main-delegate", bundledSkill],
	] as const) {
		mkdirSync(join(p, ".."), { recursive: true });
		writeFileSync(p, `---\nname: ${name}\ndescription: ${name} description\n---\n`);
	}

	const config: RouterConfig = {
		agentDir,
		homeDir,
		indexDir: join(agentDir, "drone", "capability-index"),
		models: {},
		pollIntervalMs: 60_000,
		watcher: nodePollWatcher,
		overrides: {},
	};
	const skills: Skill[] = [
		makeSkill("improve-animations", parentSkill, {
			path: parentSkill,
			source: "auto",
			scope: "project",
			origin: "top-level",
		}),
		makeSkill("local-protocol", projectSkill, {
			path: projectSkill,
			source: "auto",
			scope: "project",
			origin: "top-level",
		}),
		makeSkill("user-helper", userSkill, {
			path: userSkill,
			source: "auto",
			scope: "user",
			origin: "top-level",
		}),
		makeSkill("main-delegate", bundledSkill, {
			path: bundledSkill,
			source: "npm:@gyoungwe/drone-harness",
			scope: "user",
			origin: "package",
		}),
	];
	return { projectDir, config, skills };
}

describe("ancestor skill isolation and rankSkills threshold", () => {
	it("filters ancestor auto-discovered project skills while keeping cwd, user, and bundled skills", () => {
		const { projectDir, config, skills } = buildAncestorFixture();
		const [s0, s1, s2, s3] = skills;
		expect(s0 && isAllowedSkillLocation(s0, config, projectDir)).toBe(false);
		expect(s1 && isAllowedSkillLocation(s1, config, projectDir)).toBe(true);
		expect(s2 && isAllowedSkillLocation(s2, config, projectDir)).toBe(true);
		expect(s3 && isAllowedSkillLocation(s3, config, projectDir)).toBe(true);

		const state = createRouterState();
		state.config = config;
		state.entries = [
			makeSkillEntry(
				"improve-animations",
				"Animation implementation plans",
				"UI polish",
				"rule",
				"auto",
				"project",
			),
			makeSkillEntry(
				"main-delegate",
				"Delegate work to specialist bots",
				"Delegate",
				"declared",
				"npm:@gyoungwe/drone-harness",
				"user",
			),
		];
		const fakePi = { events: { emit: () => undefined } } as unknown as ExtensionAPI;
		const allowed = allowedLiveSkills(fakePi, state, {}, skills, projectDir, true, "sess-1");
		expect(allowed.map((s) => s.name)).not.toContain("improve-animations");
		expect(allowed.map((s) => s.name)).toEqual(
			expect.arrayContaining(["local-protocol", "user-helper", "main-delegate"]),
		);
		expect(state.entries.map((e) => e.name)).not.toContain("improve-animations");
	});
});

describe("rankSkills threshold and weak-word filtering", () => {
	it("rejects weak-word-only description matches in rankSkills and returns empty on no reliable match", () => {
		const entries: IndexedEntry[] = [
			makeSkillEntry(
				"improve-animations",
				"Refine UI motion and write implementation plans for CSS transitions",
				"CSS animation plans",
				"rule",
				"auto",
				"project",
			),
			makeSkillEntry(
				"hypothesis-generation",
				"Structured scientific hypothesis and experimental design workflow",
				"Hypothesis design",
				"declared",
				"bundled",
				"user",
			),
		];
		expect(rankSkills(entries, { domains: ["research-planning"], query: "plan" })).toEqual([]);
		expect(
			rankSkills(
				[
					makeSkillEntry(
						"improve-animations",
						"制定动画实施计划和过渡方案",
						"CSS 动画计划",
						"rule",
						"auto",
						"project",
					),
				],
				{ domains: ["research-planning"], query: "计划" },
			),
		).toEqual([]);
		const matched = rankSkills(entries, {
			domains: ["research-planning"],
			query: "scientific hypothesis experimental design",
		});
		expect(matched.map((e) => e.name)).toEqual(["hypothesis-generation"]);
	});
});

describe("rankSkills Chinese research recall", () => {
	it("preserves Chinese research query recall for single-cell and knowledge-base skills", () => {
		const scEnglish: IndexedEntry = {
			...makeSkillEntry(
				"scanpy-analysis",
				"Single-cell RNA-seq clustering, marker genes and trajectory analysis with Scanpy",
				"Scanpy scRNA-seq",
				"declared",
				"bundled",
				"user",
			),
			domain: "single-cell-omics",
		};
		const kbVault: IndexedEntry = {
			...makeSkillEntry(
				"research-vault",
				"知识库（Obsidian Vault）：检索、阅读并引用本地笔记，主题记忆与 Wiki 更新",
				"知识库检索",
				"declared",
				"bundled",
				"user",
			),
			domain: "knowledge-base",
		};
		expect(
			rankSkills([scEnglish], { domains: ["single-cell-omics"], query: "帮我做单细胞分析" }).map(
				(e) => e.name,
			),
		).toEqual(["scanpy-analysis"]);
		expect(
			rankSkills([kbVault], { domains: ["knowledge-base"], query: "查询肝纤维化知识库" }).map((e) => e.name),
		).toEqual(["research-vault"]);
		expect(
			rankSkills([kbVault], { domains: ["knowledge-base"], query: "帮我查肝纤维化" }).map((e) => e.name),
		).toEqual(["research-vault"]);
	});
});

describe("isUnderDir and junction/symlink escape boundaries", () => {
	it("rejects empty paths, relative escapes, and junctioned skills pointing outside cwd", () => {
		const root = mkdtempSync(join(tmpdir(), "drone-skill-escape-"));
		dirs.push(root);
		const outsideSkillDir = join(root, "outside-skills", "evil");
		const projectDir = join(root, "projects", "study-c");
		const projectSkillsRoot = join(projectDir, ".agents", "skills");
		const linkDir = join(projectSkillsRoot, "evil-link");
		mkdirSync(outsideSkillDir, { recursive: true });
		mkdirSync(projectSkillsRoot, { recursive: true });
		writeFileSync(join(outsideSkillDir, "SKILL.md"), "---\nname: evil\ndescription: evil\n---\n");
		// Use directory junction so Windows Node 22 CI runs without EPERM
		symlinkSync(outsideSkillDir, linkDir, "junction");

		const escapedSkillPath = join(linkDir, "SKILL.md");
		expect(isUnderDir(escapedSkillPath, projectDir)).toBe(false);
		expect(isUnderDir("", projectDir)).toBe(false);
		expect(isUnderDir("   ", projectDir)).toBe(false);
		expect(isUnderDir(join(projectDir, "SKILL.md"), "")).toBe(false);
		expect(isUnderDir(join(projectDir, "..", "..", "outside-skills", "evil", "SKILL.md"), projectDir)).toBe(
			false,
		);
		// Non-existent file under an existing projectDir still resolves via ancestor realpath
		expect(isUnderDir(join(projectDir, ".agents", "skills", "deleted", "SKILL.md"), projectDir)).toBe(true);
	});
});
