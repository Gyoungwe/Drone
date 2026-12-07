import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { normalizeRepositoryUrl, resolveSkillRepository } from "./skill-repository-url";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

describe("normalizeRepositoryUrl", () => {
	it("normalizes https, git+https, scp, ssh, and github shorthand URLs", () => {
		expect(normalizeRepositoryUrl("https://github.com/tt-a1i/archify.git")).toBe(
			"https://github.com/tt-a1i/archify",
		);
		expect(normalizeRepositoryUrl("git+https://github.com/org/repo.git/")).toBe(
			"https://github.com/org/repo",
		);
		expect(normalizeRepositoryUrl("git@github.com:org/repo.git")).toBe("https://github.com/org/repo");
		expect(normalizeRepositoryUrl("ssh://git@gitlab.com/team/pkg.git")).toBe("https://gitlab.com/team/pkg");
		expect(normalizeRepositoryUrl("github:owner/repo")).toBe("https://github.com/owner/repo");
		expect(normalizeRepositoryUrl("owner/repo", true)).toBe("https://github.com/owner/repo");
	});

	it("rejects unsafe protocols, control characters, and invalid shorthands", () => {
		expect(normalizeRepositoryUrl("javascript:alert(1)")).toBeUndefined();
		expect(normalizeRepositoryUrl("file:///etc/passwd")).toBeUndefined();
		expect(normalizeRepositoryUrl("owner/repo", false)).toBeUndefined();
		expect(normalizeRepositoryUrl("https://github.com/org/repo\r\n/evil")).toBeUndefined();
		expect(normalizeRepositoryUrl("git@github.com:org/repo\u0000")).toBeUndefined();
	});
});

describe("resolveSkillRepository", () => {
	it("resolves from ~/.agents/.skill-lock.json with sourceUrl and skillPath", () => {
		const homeDir = makeTempDir("drone-skill-home-");
		mkdirSync(join(homeDir, ".agents", "skills", "archify"), { recursive: true });
		writeFileSync(
			join(homeDir, ".agents", ".skill-lock.json"),
			JSON.stringify({
				skills: {
					archify: {
						source: "tt-a1i/archify",
						sourceUrl: "https://github.com/tt-a1i/archify.git",
						skillPath: "archify/SKILL.md",
					},
				},
			}),
		);
		const filePath = join(homeDir, ".agents", "skills", "archify", "SKILL.md");
		writeFileSync(filePath, "# Archify");

		expect(resolveSkillRepository({ name: "archify", filePath, source: "auto" }, { homeDir })).toEqual({
			repository: "https://github.com/tt-a1i/archify",
			path: "archify/SKILL.md",
		});
	});

	it("resolves from <agentDir>/drone/skill-repositories.json when file is under installRoot", () => {
		const homeDir = makeTempDir("drone-skill-home-");
		const agentDir = join(homeDir, ".pi", "agent");
		const installRoot = join(homeDir, "repos", "bio-pack");
		mkdirSync(join(agentDir, "drone"), { recursive: true });
		mkdirSync(join(installRoot, "skills", "rnaseq"), { recursive: true });
		const filePath = join(installRoot, "skills", "rnaseq", "SKILL.md");
		writeFileSync(filePath, "# RNA-seq");
		writeFileSync(
			join(agentDir, "drone", "skill-repositories.json"),
			JSON.stringify({
				repositories: [{ name: "bio-pack", source: "lab/bio-pack", installRoot }],
			}),
		);

		expect(
			resolveSkillRepository({ name: "rnaseq", filePath, source: "local" }, { homeDir, agentDir }),
		).toEqual({
			repository: "https://github.com/lab/bio-pack",
			path: "skills/rnaseq/SKILL.md",
		});
	});
});

describe("resolveSkillRepository symlinks and desktop repositories", () => {
	it("follows symlink realpath into a git repo or worktree and matches lock by realpath dir name", async () => {
		const { symlinkSync } = await import("node:fs");
		const homeDir = makeTempDir("drone-skill-home-");
		const worktreeRoot = join(homeDir, "worktrees", "drone-wt");
		const commonGit = join(homeDir, "main-repo", ".git");
		const wtGitDir = join(commonGit, "worktrees", "drone-wt");
		mkdirSync(wtGitDir, { recursive: true });
		writeFileSync(
			join(commonGit, "config"),
			'[remote "origin"]\n\turl = git@github.com:Gyoungwe/Drone.git\n',
		);
		writeFileSync(join(wtGitDir, "commondir"), "../..\n");
		mkdirSync(join(worktreeRoot, ".agents", "skills", "drone-maintenance"), { recursive: true });
		writeFileSync(join(worktreeRoot, ".git"), `gitdir: ${wtGitDir}\n`);
		const realSkillFile = join(worktreeRoot, ".agents", "skills", "drone-maintenance", "SKILL.md");
		writeFileSync(realSkillFile, "# Drone Maintenance");

		const piSkills = join(homeDir, ".pi", "agent", "skills");
		mkdirSync(piSkills, { recursive: true });
		const linkDir = join(piSkills, "drone-maintenance-link");
		symlinkSync(join(worktreeRoot, ".agents", "skills", "drone-maintenance"), linkDir);

		expect(
			resolveSkillRepository(
				{ name: "drone-maintenance", filePath: join(linkDir, "SKILL.md"), source: "user" },
				{ homeDir },
			),
		).toEqual({
			repository: "https://github.com/Gyoungwe/Drone",
		});
	});

	it("matches .skill-lock.json by symlink realpath directory name", async () => {
		const { symlinkSync } = await import("node:fs");
		const homeDir = makeTempDir("drone-skill-home-");
		const piSkills = join(homeDir, ".pi", "agent", "skills");
		mkdirSync(piSkills, { recursive: true });
		const realLockDir = join(homeDir, "external", "archify");
		mkdirSync(realLockDir, { recursive: true });
		writeFileSync(join(realLockDir, "SKILL.md"), "# Archify");
		const aliasDir = join(piSkills, "my-archify-alias");
		symlinkSync(realLockDir, aliasDir);
		mkdirSync(join(homeDir, ".agents"), { recursive: true });
		writeFileSync(
			join(homeDir, ".agents", ".skill-lock.json"),
			JSON.stringify({
				skills: {
					archify: { source: "tt-a1i/archify", skillPath: "archify/SKILL.md" },
				},
			}),
		);
		expect(
			resolveSkillRepository(
				{ name: "my-archify-alias", filePath: join(aliasDir, "SKILL.md"), source: "user" },
				{ homeDir },
			),
		).toEqual({
			repository: "https://github.com/tt-a1i/archify",
			path: "archify/SKILL.md",
		});
	});
});

describe("resolveSkillRepository desktop userData repositories", () => {
	it("resolves from <userDataDir>/research-skills/repositories.json", () => {
		const homeDir = makeTempDir("drone-skill-home-");
		const userDataDir = join(homeDir, "AppData");
		const installRoot = join(userDataDir, "research-skills", "repositories", "repo1");
		mkdirSync(join(installRoot, "cellchat"), { recursive: true });
		const filePath = join(installRoot, "cellchat", "SKILL.md");
		writeFileSync(filePath, "# CellChat");
		writeFileSync(
			join(userDataDir, "research-skills", "repositories.json"),
			JSON.stringify({
				version: 1,
				repositories: [{ name: "cellchat-pack", source: "https://github.com/org/cellchat", installRoot }],
			}),
		);

		expect(
			resolveSkillRepository({ name: "cellchat", filePath, source: "local" }, { homeDir, userDataDir }),
		).toEqual({
			repository: "https://github.com/org/cellchat",
			path: "cellchat/SKILL.md",
		});
	});

	it("handles ..foo child and sibling directories without prefix bypass", () => {
		const homeDir = makeTempDir("drone-skill-home-");
		const userDataDir = join(homeDir, "AppData");
		const reposBase = join(userDataDir, "research-skills", "repositories");
		const installRoot = join(reposBase, "repo1");
		const childDotDotDir = join(installRoot, "..foo");
		const siblingDotDotDir = join(reposBase, "..foo");
		mkdirSync(childDotDotDir, { recursive: true });
		mkdirSync(siblingDotDotDir, { recursive: true });

		const childSkill = join(childDotDotDir, "SKILL.md");
		const siblingSkill = join(siblingDotDotDir, "SKILL.md");
		writeFileSync(childSkill, "# Inside");
		writeFileSync(siblingSkill, "# Sibling");
		writeFileSync(
			join(userDataDir, "research-skills", "repositories.json"),
			JSON.stringify({
				version: 1,
				repositories: [{ name: "pack-a", source: "https://github.com/org/pack-a", installRoot }],
			}),
		);

		expect(
			resolveSkillRepository(
				{ name: "inside-skill", filePath: childSkill, source: "local" },
				{ homeDir, userDataDir },
			),
		).toEqual({
			repository: "https://github.com/org/pack-a",
			path: "..foo/SKILL.md",
		});
		expect(
			resolveSkillRepository(
				{ name: "sibling-skill", filePath: siblingSkill, source: "local" },
				{ homeDir, userDataDir },
			),
		).toBeUndefined();
	});
});

describe("resolveSkillRepository ancestor and frontmatter fallbacks", () => {
	it("resolves from ancestor .git/config and stops before homeDir", () => {
		const homeDir = makeTempDir("drone-skill-home-");
		// Put a misleading .git/config directly in homeDir that MUST NOT be read
		mkdirSync(join(homeDir, ".git"), { recursive: true });
		writeFileSync(
			join(homeDir, ".git", "config"),
			'[remote "origin"]\n\turl = git@github.com:wrong/home.git\n',
		);

		const localDir = join(homeDir, "plain-skill");
		mkdirSync(localDir, { recursive: true });
		const localFile = join(localDir, "SKILL.md");
		writeFileSync(localFile, "# Local only");
		expect(
			resolveSkillRepository({ name: "plain-skill", filePath: localFile, source: "local" }, { homeDir }),
		).toBeUndefined();

		const repoRoot = join(homeDir, "work", "my-repo");
		mkdirSync(join(repoRoot, ".git"), { recursive: true });
		mkdirSync(join(repoRoot, "skills", "demo"), { recursive: true });
		writeFileSync(
			join(repoRoot, ".git", "config"),
			'[remote "origin"]\n\turl = git@github.com:team/my-repo.git\n',
		);
		const repoSkill = join(repoRoot, "skills", "demo", "SKILL.md");
		writeFileSync(repoSkill, "# Demo");

		expect(
			resolveSkillRepository({ name: "demo", filePath: repoSkill, source: "project" }, { homeDir }),
		).toEqual({
			repository: "https://github.com/team/my-repo",
		});
	});

	it("falls back to SKILL.md frontmatter repository or homepage", () => {
		const homeDir = makeTempDir("drone-skill-home-");
		const skillDir = join(homeDir, "custom-skill");
		mkdirSync(skillDir, { recursive: true });
		const filePath = join(skillDir, "SKILL.md");
		writeFileSync(
			filePath,
			"---\nname: custom-skill\nhomepage: https://example.org/custom-skill\n---\n\n# Body\n",
		);

		expect(resolveSkillRepository({ name: "custom-skill", filePath, source: "local" }, { homeDir })).toEqual({
			repository: "https://example.org/custom-skill",
		});
	});

	it("ignores synthetic/relative paths and prototype keys without climbing process.cwd()", () => {
		const homeDir = makeTempDir("drone-skill-home-");
		expect(
			resolveSkillRepository({ name: "toString", filePath: "<loader:user>", source: "user" }, { homeDir }),
		).toBeUndefined();
		expect(
			resolveSkillRepository({ name: "draft", filePath: "relative/SKILL.md", source: "local" }, { homeDir }),
		).toBeUndefined();
	});
});

describe("resolveSkillRepository official research packs", () => {
	it("maps unpinned skills installed under <agentDir>/skills/research-packs/<sourceId>/ to their official GitHub repo", () => {
		const homeDir = makeTempDir("drone-skill-home-");
		const agentDir = join(homeDir, ".pi", "agent");
		const skillDir = join(
			agentDir,
			"skills",
			"research-packs",
			"bioskills",
			"metagenomics",
			"brand-new-skill",
		);
		mkdirSync(skillDir, { recursive: true });
		const filePath = join(skillDir, "SKILL.md");
		writeFileSync(filePath, "---\nname: brand-new-skill\ndescription: Upstream bioSkill\n---\n");

		expect(
			resolveSkillRepository({ name: "brand-new-skill", filePath, source: "local" }, { homeDir, agentDir }),
		).toEqual({
			repository: "https://github.com/GPTomics/bioSkills",
			path: "metagenomics/brand-new-skill/SKILL.md",
		});
	});
});
