import { describe, expect, it } from "vitest";
import { resolveSkillRepoSource, resolveSkillUrlCandidates } from "./skill-source-shorthand";

describe("skill-source-shorthand", () => {
	it("expands owner/repo@skill-name into primary skills/ and fallback root candidates", () => {
		expect(resolveSkillUrlCandidates("vercel-labs/skills@find-skills")).toEqual([
			"https://raw.githubusercontent.com/vercel-labs/skills/HEAD/skills/find-skills/SKILL.md",
			"https://raw.githubusercontent.com/vercel-labs/skills/HEAD/find-skills/SKILL.md",
		]);
	});

	it("converts GitHub blob SKILL.md URLs into raw.githubusercontent.com URLs", () => {
		expect(
			resolveSkillUrlCandidates(
				"https://github.com/anthropics/skills/blob/main/skills/skill-creator/SKILL.md",
			),
		).toEqual(["https://raw.githubusercontent.com/anthropics/skills/main/skills/skill-creator/SKILL.md"]);
	});

	it("leaves standard raw HTTPS URLs untouched", () => {
		const raw = "https://raw.example.org/skills/cellchat/SKILL.md";
		expect(resolveSkillUrlCandidates(raw)).toEqual([raw]);
		expect(resolveSkillUrlCandidates("   ")).toEqual([]);
	});

	it("expands owner/repo shorthand into a GitHub .git URL", () => {
		expect(resolveSkillRepoSource("anthropics/skills")).toEqual({
			source: "https://github.com/anthropics/skills.git",
		});
		expect(resolveSkillRepoSource("anthropics/skills.git")).toEqual({
			source: "https://github.com/anthropics/skills.git",
		});
	});

	it("splits GitHub tree URLs into git source, ref and optional subpath", () => {
		expect(resolveSkillRepoSource("https://github.com/anthropics/skills/tree/main/skills/bio")).toEqual({
			source: "https://github.com/anthropics/skills.git",
			ref: "main",
			subpath: "skills/bio",
		});
		expect(resolveSkillRepoSource("https://github.com/anthropics/skills/tree/v2.0")).toEqual({
			source: "https://github.com/anthropics/skills.git",
			ref: "v2.0",
		});
	});

	it("leaves plain git URLs untouched", () => {
		expect(resolveSkillRepoSource("https://git.example.org/lab/skills.git")).toEqual({
			source: "https://git.example.org/lab/skills.git",
		});
		expect(resolveSkillRepoSource("git@github.com:anthropics/skills.git")).toEqual({
			source: "git@github.com:anthropics/skills.git",
		});
	});
});

describe("skill-source-shorthand security boundaries", () => {
	it("preserves slash-containing branches in GitHub blob URLs and rejects traversal, empty segments, credentials, and unsafe schemes", () => {
		expect(
			resolveSkillUrlCandidates("https://github.com/anthropics/skills/blob/feature/v2/skills/bio/SKILL.md"),
		).toEqual(["https://raw.githubusercontent.com/anthropics/skills/feature/v2/skills/bio/SKILL.md"]);

		for (const badSkill of [
			"../evil@skill",
			"owner/..@skill",
			"owner/repo@../secret",
			"owner/repo@a//b",
			"owner/repo@/leading",
			"http://example.org/SKILL.md",
			"file:///etc/passwd",
			"javascript:alert(1)",
			"https://user:pass@github.com/owner/repo/blob/main/SKILL.md",
			"https://github.com/owner/repo/blob/main/skills/%2e%2e/secret/SKILL.md",
		]) {
			expect(() => resolveSkillUrlCandidates(badSkill)).toThrow();
		}

		for (const badRepo of [
			"../evil",
			"owner/..",
			"http://github.com/owner/repo.git",
			"file:///tmp/repo",
			"javascript:alert(1)",
			"https://user:pass@github.com/owner/repo.git",
			"https://github.com/owner/repo/tree/main/skills/%2e%2e/etc",
			"https://github.com/owner/repo/tree/main/skills//empty",
			"-oProxyCommand=id@host:repo.git",
			"git@-github.com:owner/repo.git",
			"git@github.com:owner/../../etc/passwd",
			"git@github.com:owner/./repo.git",
			"git@github.com:owner/repo with space.git",
		]) {
			expect(() => resolveSkillRepoSource(badRepo)).toThrow();
		}
	});
});
