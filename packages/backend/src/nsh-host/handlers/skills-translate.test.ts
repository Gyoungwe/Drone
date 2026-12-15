import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LoadedSkill } from "@drone/shared";
import { expect, it, vi } from "vitest";
import type { NshHostContext, SkillCatalogEntry, SkillTranslateResult } from "../types";
import { usageSettings } from "./settings-usage";
import { skillSettings } from "./skills";
import { parseSummaries, resolveSkillSummaryModel, skillSummaryCacheKey } from "./skills-translate";

function makeSkill(index: number, description?: string): LoadedSkill {
	return {
		name: `skill-${index}`,
		description: description ?? `Analyze biomedical dataset ${index}`,
		scope: "user",
		source: "user",
		path: "SKILL.md",
		disableModelInvocation: false,
	};
}

async function setup(
	onTestFinished: (fn: () => Promise<void> | void) => void,
	opts: {
		skills: LoadedSkill[];
		summaryModel?: string;
		translationModel?: string;
		completeSummary?: NshHostContext["backend"]["completeSummary"];
	},
) {
	const root = await mkdtemp(join(tmpdir(), "nsh-skill-tr-"));
	const agentDir = join(root, "agent");
	const cwd = join(root, "project");
	await mkdir(agentDir, { recursive: true });
	await mkdir(cwd, { recursive: true });
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	const ctx: NshHostContext = {
		agentDir,
		defaultCwd: cwd,
		workspaceRoots: new Set([cwd]),
		emitEvent: () => undefined,
		backend: {
			sessions: {
				listSlashCommandsForCwd: vi.fn(async () =>
					opts.skills.map((skill) => ({
						skill,
						name: skill.name,
						description: skill.description,
						source: "skill" as const,
						supported: true,
					})),
				),
			} as unknown as NonNullable<NshHostContext["backend"]["sessions"]>,
			models: {
				getSummaryModel: vi.fn(async () => opts.summaryModel),
				getTranslationModel: vi.fn(async () => opts.translationModel),
			} as unknown as NonNullable<NshHostContext["backend"]["models"]>,
			...(opts.completeSummary ? { completeSummary: opts.completeSummary } : {}),
		},
	};
	return { ctx, handlers: skillSettings(ctx) };
}

it("parseSummaries handles plain JSON, fenced JSON blocks, and prose-wrapped arrays", () => {
	expect(parseSummaries('["查找文献", "绘制图表"]')).toEqual(["查找文献", "绘制图表"]);
	expect(parseSummaries('```json\n["查找文献", "绘制图表"]\n```')).toEqual(["查找文献", "绘制图表"]);
	expect(parseSummaries('```\n["单条翻译"]\n```')).toEqual(["单条翻译"]);
	expect(parseSummaries('```text\nignored\n```\n```json\n["二段围栏"]\n```')).toEqual(["二段围栏"]);
	expect(parseSummaries('结果如下：\n["文献综述", "序列比对"]\n完毕')).toEqual(["文献综述", "序列比对"]);
	expect(parseSummaries("not json at all")).toEqual([]);
	expect(parseSummaries('{"a": 1}')).toEqual([]);
});

it("resolveSkillSummaryModel prefers summaryModel and falls back to translationModel", async ({
	onTestFinished,
}) => {
	const both = await setup(onTestFinished, {
		skills: [],
		summaryModel: "openai/gpt-4o-mini",
		translationModel: "deepseek/deepseek-chat",
	});
	expect(await resolveSkillSummaryModel(both.ctx)).toBe("openai/gpt-4o-mini");

	const fallback = await setup(onTestFinished, {
		skills: [],
		translationModel: "deepseek/deepseek-chat",
	});
	expect(await resolveSkillSummaryModel(fallback.ctx)).toBe("deepseek/deepseek-chat");

	const none = await setup(onTestFinished, { skills: [] });
	expect(await resolveSkillSummaryModel(none.ctx)).toBeNull();
});

it("listSkills omits 原文 · prefix when untranslated and auto-translates <=16 skills via translationModel", async ({
	onTestFinished,
}) => {
	const completeSummary = vi.fn(async () => '```json\n["分析生信数据集1", "分析生信数据集2"]\n```');
	const noModel = await setup(onTestFinished, {
		skills: [makeSkill(1)],
		completeSummary,
	});
	const untranslated = (await noModel.handlers["settings.listSkills"]?.()) as SkillCatalogEntry[];
	expect(untranslated[0]).toMatchObject({
		summarySource: "original",
		summaryZh: "Analyze biomedical dataset 1",
	});
	expect(untranslated[0]?.summaryZh).not.toContain("原文 · ");

	const withTranslation = await setup(onTestFinished, {
		skills: [makeSkill(1), makeSkill(2)],
		translationModel: "deepseek/deepseek-chat",
		completeSummary,
	});
	const translated = (await withTranslation.handlers["settings.listSkills"]?.()) as SkillCatalogEntry[];
	expect(translated).toMatchObject([
		{ id: "skill-1", summarySource: "generated", summaryZh: "分析生信数据集1" },
		{ id: "skill-2", summarySource: "generated", summaryZh: "分析生信数据集2" },
	]);
	expect(completeSummary).toHaveBeenCalledTimes(1);
});

it("listSkills does not block when more than 16 skills are pending", async ({ onTestFinished }) => {
	const completeSummary = vi.fn(async () => "[]");
	const skills = Array.from({ length: 20 }, (_, i) => makeSkill(i + 1));
	const { handlers } = await setup(onTestFinished, {
		skills,
		translationModel: "deepseek/deepseek-chat",
		completeSummary,
	});
	const listed = (await handlers["settings.listSkills"]?.()) as SkillCatalogEntry[];
	expect(listed).toHaveLength(20);
	expect(listed[0]).toMatchObject({
		summarySource: "original",
		summaryZh: "Analyze biomedical dataset 1",
	});
	expect(completeSummary).not.toHaveBeenCalled();
});

it("translateSkills translates in batches, persists SHA-256 cache, and clamps batchSize", async ({
	onTestFinished,
}) => {
	const completeSummary = vi.fn(async (_sys: string, text: string) => {
		const items = JSON.parse(text) as string[];
		return `\`\`\`json\n${JSON.stringify(items.map((_, i) => `中文技能简介${i + 1}`))}\n\`\`\``;
	});
	const skills = Array.from({ length: 20 }, (_, i) => makeSkill(i + 1));
	const { handlers } = await setup(onTestFinished, {
		skills,
		translationModel: "deepseek/deepseek-chat",
		completeSummary,
	});

	const first = (await handlers["settings.translateSkills"]?.({ batchSize: 6 })) as SkillTranslateResult;
	expect(first).toMatchObject({
		translatedCount: 6,
		remainingCount: 14,
		totalPendingBefore: 20,
		modelRef: "deepseek/deepseek-chat",
	});
	expect(first.error).toBeUndefined();
	expect(first.updatedSkills).toHaveLength(6);
	expect(first.updatedSkills[0]).toMatchObject({
		id: "skill-1",
		summarySource: "generated",
		summaryZh: "中文技能简介1",
	});

	const targeted = (await handlers["settings.translateSkills"]?.({
		skillIds: ["skill-19", "skill-20"],
	})) as SkillTranslateResult;
	expect(targeted).toMatchObject({
		translatedCount: 2,
		remainingCount: 0,
		totalPendingBefore: 2,
	});

	const finalBatch = (await handlers["settings.translateSkills"]?.({
		batchSize: 99,
	})) as SkillTranslateResult;
	expect(finalBatch).toMatchObject({
		translatedCount: 12,
		remainingCount: 0,
		totalPendingBefore: 12,
	});
	expect(completeSummary).toHaveBeenCalledTimes(3);
});

it("translateSkills returns clear error when model is missing or completion fails/returns invalid output", async ({
	onTestFinished,
}) => {
	const noModel = await setup(onTestFinished, { skills: [makeSkill(1), makeSkill(2)] });
	expect(await noModel.handlers["settings.translateSkills"]?.()).toEqual({
		translatedCount: 0,
		remainingCount: 2,
		totalPendingBefore: 2,
		modelRef: null,
		error: "请先在「模型与供应商」中选择翻译与轻量摘要模型",
		updatedSkills: [],
	});

	const failing = await setup(onTestFinished, {
		skills: [makeSkill(1)],
		translationModel: "deepseek/deepseek-chat",
		completeSummary: vi.fn(async () => {
			throw new Error("upstream 429 rate limited");
		}),
	});
	expect(await failing.handlers["settings.translateSkills"]?.()).toMatchObject({
		translatedCount: 0,
		remainingCount: 1,
		totalPendingBefore: 1,
		modelRef: "deepseek/deepseek-chat",
		error: "upstream 429 rate limited",
		updatedSkills: [],
	});

	const badJson = await setup(onTestFinished, {
		skills: [makeSkill(1)],
		translationModel: "deepseek/deepseek-chat",
		completeSummary: vi.fn(async () => "sorry I cannot help"),
	});
	const badRes = (await badJson.handlers["settings.translateSkills"]?.()) as SkillTranslateResult | undefined;
	expect(badRes).toMatchObject({
		translatedCount: 0,
		remainingCount: 1,
		totalPendingBefore: 1,
		updatedSkills: [],
	});
	expect(badRes?.error).toBeTruthy();
});

it("translateSkills validates batchSize and skillIds inputs", async ({ onTestFinished }) => {
	const { handlers } = await setup(onTestFinished, { skills: [makeSkill(1)] });
	await expect(handlers["settings.translateSkills"]?.("bad")).rejects.toMatchObject({
		code: "INVALID_ARGS",
	});
	await expect(handlers["settings.translateSkills"]?.({ batchSize: Number.NaN })).rejects.toMatchObject({
		code: "INVALID_ARGS",
	});
	await expect(
		handlers["settings.translateSkills"]?.({ skillIds: Array.from({ length: 51 }, (_, i) => `s-${i}`) }),
	).rejects.toMatchObject({ code: "INVALID_ARGS" });
	await expect(handlers["settings.translateSkills"]?.({ skillIds: [""] })).rejects.toMatchObject({
		code: "INVALID_ARGS",
	});
});

it("translateSkills sanitizes control/BiDi chars, ignores poisoned cache, hydrates usage, and computes exact remainingCount", async ({
	onTestFinished,
}) => {
	const dupA = makeSkill(1, "Shared English bio description");
	const dupB = makeSkill(1, "Shared English bio description");
	const poisoned = makeSkill(2, "Second English bio description");
	const completeSummary = vi.fn(async (_sys: string, text: string) => {
		const items = JSON.parse(text) as string[];
		return JSON.stringify(items.map((_, i) => `  安全中文简介${i + 1}\r\n\u202e注入测试\u0007  `));
	});
	const { ctx, handlers } = await setup(onTestFinished, {
		skills: [dupA, dupB, poisoned],
		translationModel: "deepseek/deepseek-chat",
		completeSummary,
	});
	const usage = usageSettings(ctx);
	await usage["settings.recordUsageEvent"]?.({ category: "skills", key: "skill-1" });
	await usage["settings.recordUsageEvent"]?.({ category: "skills", key: "skill-1" });
	const cachePath = join(ctx.agentDir, "drone", "nsh", "skill-summaries.json");
	await mkdir(join(ctx.agentDir, "drone", "nsh"), { recursive: true });
	await writeFile(
		cachePath,
		JSON.stringify({ [skillSummaryCacheKey(poisoned)]: "poisoned-non-chinese-only" }),
		"utf8",
	);

	const first = (await handlers["settings.translateSkills"]?.({ batchSize: 1 })) as SkillTranslateResult;
	expect(first.translatedCount).toBe(1);
	expect(first.remainingCount).toBe(1);
	expect(first.updatedSkills[0]).toMatchObject({
		id: "skill-1",
		summarySource: "generated",
		summaryZh: "安全中文简介1 注入测试",
		usageCount: 2,
	});
	expect(first.updatedSkills[0]?.summaryZh).not.toMatch(/[\r\n\u202e]/);

	const second = (await handlers["settings.translateSkills"]?.({ batchSize: 1 })) as SkillTranslateResult;
	expect(second.translatedCount).toBe(1);
	expect(second.remainingCount).toBe(0);
	expect(second.updatedSkills[0]).toMatchObject({
		id: "skill-2",
		summarySource: "generated",
		summaryZh: "安全中文简介1 注入测试",
	});
});
