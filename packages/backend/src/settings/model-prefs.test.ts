import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ModelPrefsService } from "./model-prefs";

const dirs: string[] = [];
function tempPrefsPath(): string {
	const dir = mkdtempSync(join(tmpdir(), "drone-model-prefs-"));
	dirs.push(dir);
	return join(dir, "model-prefs.json");
}

afterEach(() => {
	while (dirs.length) {
		const dir = dirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

describe("ModelPrefsService concurrency and cache integrity", () => {
	it("preserves both writes under concurrent setModelHidden and setSubagentModel calls", async () => {
		const path = tempPrefsPath();
		const service = new ModelPrefsService(path);
		await Promise.all([
			service.setModelHidden("openai", "gpt-4o", true),
			service.setSubagentModel("researcher", "anthropic/claude-sonnet"),
			service.setBackgroundReviewerModel(true),
			service.setSummaryModel("openai/gpt-4o-mini"),
		]);
		const fresh = new ModelPrefsService(path);
		const prefs = await fresh.getPrefs();
		expect(prefs.hiddenModels).toEqual({ openai: ["gpt-4o"] });
		expect(prefs.subagentModels).toEqual({ researcher: "anthropic/claude-sonnet" });
		expect(prefs.backgroundReviewerModel).toBe(true);
		expect(await fresh.getSummaryModel()).toBe("openai/gpt-4o-mini");
	});

	it("does not pollute in-memory cache when underlying JsonStore.update rejects", async () => {
		const path = tempPrefsPath();
		const service = new ModelPrefsService(path);
		await service.setModelHidden("openai", "gpt-4o", true);

		// 模拟外部损坏磁盘文件，触发 JsonStore.update 拒绝写入
		writeFileSync(path, "{corrupted json", "utf8");
		await expect(service.setSubagentModel("coder", "openai/gpt-5")).rejects.toThrow(/损坏/);

		// 内存缓存仍保持写前一致状态，不含未落盘的 coder
		expect(await service.getSubagentModel("coder")).toBeUndefined();
		expect(await service.isModelHidden("openai", "gpt-4o")).toBe(true);
	});

	it("does not overwrite fresh committed cache when a cold-start read races with a mutation", async () => {
		const path = tempPrefsPath();
		writeFileSync(path, JSON.stringify({ subagentModels: { alpha: "old/model" } }), "utf8");
		const service = new ModelPrefsService(path);

		const [, mutated] = await Promise.all([
			service.getPrefs(),
			service.setSubagentModel("alpha", "new/model"),
		]);
		expect(mutated.subagentModels.alpha).toBe("new/model");
		expect(await service.getSubagentModel("alpha")).toBe("new/model");
	});
});
