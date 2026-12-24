import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
	bm25Scores,
	FIGURE_RECIPE_DOMAINS,
	FIGURE_RECIPE_SKILL,
	lexicalCoverage,
	matchFigureRecipeLexical,
} from "../router/lexical.ts";
import { HARNESS_CONTRACT, renderHarnessPromptLayer } from "./contract.ts";

const SKILL_PATH = resolve(import.meta.dirname, "../../skills/figure-aesthetic-recipe/SKILL.md");

describe("figure-aesthetic-recipe skill & contract wiring", () => {
	const skillContent = readFileSync(SKILL_PATH, "utf8");

	it("defines valid frontmatter and complete Ingest/Apply workflow in SKILL.md", () => {
		expect(skillContent).toMatch(/^---\r?\n[\s\S]*?name:\s*figure-aesthetic-recipe\b[\s\S]*?\r?\n---/);
		expect(skillContent).toContain("domain: figures-presentation");
		expect(skillContent).toContain("Ingest Mode");
		expect(skillContent).toContain("Apply Mode");
		expect(skillContent).not.toContain("Plotting-Recipes/");
		expect(skillContent).toContain("figure-recipe");
		expect(skillContent).toContain("type: figure-recipe");
		expect(skillContent).toContain("chart_type:");
		expect(skillContent).toContain("palette:");
		expect(skillContent).toContain("source:");
		expect(skillContent).toContain("updated:");
		expect(skillContent).toContain("## 图表类型与触发场景");
		expect(skillContent).toContain("## 配色与排版硬规则");
		expect(skillContent).toContain("## 可复用参考脚本（Python / R）");
		expect(skillContent).toContain("## 审美要点与迭代微调记录");
		expect(skillContent).toContain("600 DPI PNG");
		expect(skillContent).toContain("knowledge_wiki");
		expect(skillContent).toContain("knowledge_read");
		expect(skillContent).toContain("knowledge_search");
		expect(skillContent).toContain("paper2agent-remote");
		expect(skillContent).toContain("strict");
	});

	it("enforces flat knowledge_wiki paths and workspace-source anti-loop constraints in SKILL.md", () => {
		expect(Buffer.byteLength(skillContent, "utf8")).toBeLessThanOrEqual(3 * 1024);
		expect(skillContent).toContain("Wiki/<chart_type>-<slug>.md");
		expect(skillContent).toContain("Projects/<project>/Wiki/<chart_type>-<slug>.md");
		expect(skillContent).toContain("Index.md");
		expect(skillContent).toContain("source_paths");
		expect(skillContent).toContain("Sources/");
		expect(skillContent).toContain("memory_save");
		expect(skillContent).toContain("禁止无限重试循环");
	});

	it("keeps phantom Plotting-Recipes/ directory out of global HARNESS_CONTRACT", () => {
		expect(HARNESS_CONTRACT).not.toContain("Plotting-Recipes/");

		const rendered = renderHarnessPromptLayer("default", ["figure-aesthetic-recipe"], "quick");
		expect(rendered).not.toContain("Plotting-Recipes/");
		expect(rendered).toContain("figure-aesthetic-recipe");
	});

	it("routes plotting aesthetic cues to plotting/knowledge domains and figure-aesthetic-recipe", () => {
		const positiveQueries = [
			"帮我从这张参考图提炼审美配方",
			"按照知识库里的绘图配方调整配色排版",
			"解析这个 paper2agent 链接的出图风格",
			"画一张顶刊风格的火山图",
			"按已有风格重绘聚类热图",
		];

		for (const query of positiveQueries) {
			const match = matchFigureRecipeLexical(query);
			expect(match.matched).toBe(true);
			expect(match.domains).toEqual(FIGURE_RECIPE_DOMAINS);
			expect(match.skill).toBe(FIGURE_RECIPE_SKILL);
		}

		const unrelated = matchFigureRecipeLexical("检查 package.json 依赖版本并修复 lint 报错");
		expect(unrelated).toEqual({ matched: false, domains: [] });

		const description = skillContent.match(/^description:\s*(.+)$/m)?.[1] ?? "";
		expect(description.length).toBeGreaterThan(0);
		for (const cue of ["审美配方", "参考图", "Paper2Agent", "火山图", "热图"]) {
			expect(lexicalCoverage(cue, description)).toBeGreaterThan(0);
			expect(bm25Scores(cue, [description, "无关的系统配置文本"])[0]).toBeGreaterThan(0);
		}
	});
});
