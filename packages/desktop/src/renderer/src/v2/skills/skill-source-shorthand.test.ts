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
	});
});
