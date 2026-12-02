import { mkdtemp, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ModelPrefsService } from "../src/settings/model-prefs";

async function makeService() {
	const dir = await mkdtemp(join(tmpdir(), "drone-model-prefs-"));
	return {
		dir,
		path: join(dir, "model-prefs.json"),
		service: new ModelPrefsService(join(dir, "model-prefs.json")),
	};
}

it("读取含已退役 Wiki 模型审核员键的旧文件不报错，且不迁移用户数据", async () => {
	const { path, service } = await makeService();
	const retired = "knowledge-wiki-reviewer";
	await writeFile(
		path,
		JSON.stringify({
			subagentModels: { [retired]: "deepseek/v4-flash", "knowledge-navigator": "deepseek/v4-pro" },
			subagentThinking: { [retired]: "high" },
		}),
		"utf8",
	);
	expect(await service.getSubagentModel("knowledge-navigator")).toBe("deepseek/v4-pro");
	await service.setSubagentModel("knowledge-evidence", "deepseek/v4-flash");
	expect((await service.getPrefs()).subagentModels).toMatchObject({ [retired]: "deepseek/v4-flash" });
	expect((await service.getPrefs()).subagentThinking).toEqual({ [retired]: "high" });
});

describe("ModelPrefsService", () => {
	it("读写隐藏模型与子代理模型，删除配置后回到继承", async () => {
		const { service } = await makeService();
		expect(await service.getPrefs()).toEqual({
			hiddenModels: {},
			subagentModels: {},
			subagentThinking: {},
			backgroundReviewerModel: false,
		});
		await service.setModelHidden("deepseek", "v4-flash", true);
		await service.setSubagentModel("scout", "deepseek/v4-flash");
		await service.setSubagentThinking("scout", "high");
		await service.setBackgroundReviewerModel(true);
		expect(await service.getPrefs()).toEqual({
			hiddenModels: { deepseek: ["v4-flash"] },
			subagentModels: { scout: "deepseek/v4-flash" },
			subagentThinking: { scout: "high" },
			backgroundReviewerModel: true,
		});
		await service.setModelHidden("deepseek", "v4-flash", false);
		await service.setSubagentModel("scout", null);
		await service.setSubagentThinking("scout", null);
		await service.setBackgroundReviewerModel(false);
		expect(await service.getPrefs()).toEqual({
			hiddenModels: {},
			subagentModels: {},
			subagentThinking: {},
			backgroundReviewerModel: false,
		});
	});

	it("拒绝非法 Thinking 档位并规整旧文件", async () => {
		const { path, service } = await makeService();
		await writeFile(
			path,
			JSON.stringify({ subagentThinking: { scout: "ultra", reviewer: "medium" } }),
			"utf8",
		);
		expect((await service.getPrefs()).subagentThinking).toEqual({ reviewer: "medium" });
		await expect(service.setSubagentThinking("scout", "ultra" as never)).rejects.toThrow(
			"invalid subagent thinking level",
		);
	});

	it("原子写不遗留临时文件", async () => {
		const { dir, service } = await makeService();
		await service.setModelHidden("p", "m", true);
		expect((await readdir(dir)).sort()).toEqual(["model-prefs.json"]);
	});

	it("损坏文件安全回退为空配置", async () => {
		const { path, service } = await makeService();
		await writeFile(path, "{broken", "utf8");
		expect(await service.getPrefs()).toEqual({
			hiddenModels: {},
			subagentModels: {},
			subagentThinking: {},
			backgroundReviewerModel: false,
		});
	});

	it("轻量摘要模型：专门接口读写、跨实例持久、不进公开 ModelPrefs、改其他偏好不丢、null 清回跟随", async () => {
		const { path, service } = await makeService();
		expect(await service.getSummaryModel()).toBeUndefined();
		expect(await service.setSummaryModel(" deepseek/v4-flash ")).toBe("deepseek/v4-flash");
		expect(await new ModelPrefsService(path).getSummaryModel()).toBe("deepseek/v4-flash");
		expect(await service.getPrefs()).not.toHaveProperty("summaryModel");
		expect(await service.setModelHidden("deepseek", "v4-pro", true)).not.toHaveProperty("summaryModel");
		expect(await new ModelPrefsService(path).getSummaryModel()).toBe("deepseek/v4-flash");
		await expect(service.setSummaryModel("no-slash")).rejects.toThrow("provider/model");
		expect(await service.setSummaryModel(null)).toBeNull();
		expect(await new ModelPrefsService(path).getSummaryModel()).toBeUndefined();
	});
});
