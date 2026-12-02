import { describe, expect, it } from "vitest";
import { downloadSkillMarkdown, parseSkillMarkdown } from "./skill-url";

const SKILL = "---\nname: lit-review\ndescription: Review literature\n---\nBody\n";

describe("single SKILL.md URL", () => {
	it("validates the frontmatter name and description", () => {
		expect(parseSkillMarkdown(SKILL)).toEqual({ name: "lit-review", description: "Review literature" });
		expect(() => parseSkillMarkdown("no frontmatter")).toThrow(/lowercase name/u);
		expect(() => parseSkillMarkdown("---\nname: ../x\ndescription: d\n---\n")).toThrow(/lowercase name/u);
		expect(() => parseSkillMarkdown("---\nname: ok\n---\n")).toThrow(/description/u);
	});

	it("only downloads https URLs that name a SKILL.md file", async () => {
		const fetcher = async () => new Response(SKILL);
		const result = await downloadSkillMarkdown("https://raw.example.test/x/lit-review/skill.md", fetcher);
		expect(result).toMatchObject({ name: "lit-review", description: "Review literature" });
		expect(result.sha256).toMatch(/^[0-9a-f]{64}$/u);
		await expect(downloadSkillMarkdown("https://raw.example.test/x/README.md", fetcher)).rejects.toThrow(
			/SKILL\.md/u,
		);
		await expect(downloadSkillMarkdown("http://raw.example.test/x/SKILL.md", fetcher)).rejects.toThrow(
			/https/u,
		);
	});
});
