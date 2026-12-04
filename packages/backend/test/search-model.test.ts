import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ModelSettingsService } from "../src/settings/models";

const dirs: string[] = [];
afterEach(async () => {
	for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

describe("pi-research.searchModel settings (T770 Step 6)", () => {
	it("reads, updates, preserves sibling keys, and clears back to default", async () => {
		const agentDir = await mkdtemp(join(tmpdir(), "drone-search-model-"));
		dirs.push(agentDir);
		const settingsPath = join(agentDir, "settings.json");
		await writeFile(
			settingsPath,
			JSON.stringify({ defaultProvider: "anthropic", "pi-research": { sourceDir: "sources" } }, null, 2),
		);
		const service = new ModelSettingsService(join(agentDir, "drone", "model-prefs.json"), agentDir);

		expect(await service.getSearchModel()).toBeNull();
		expect(await service.setSearchModel(" deepseek/deepseek-chat ")).toBe("deepseek/deepseek-chat");
		expect(await service.getSearchModel()).toBe("deepseek/deepseek-chat");

		const afterSet = JSON.parse(await readFile(settingsPath, "utf8")) as Record<string, unknown>;
		expect(afterSet).toEqual({
			defaultProvider: "anthropic",
			"pi-research": { sourceDir: "sources", searchModel: "deepseek/deepseek-chat" },
		});

		await expect(service.setSearchModel("invalid-ref")).rejects.toThrow("provider/model");

		expect(await service.setSearchModel(null)).toBeNull();
		expect(await service.getSearchModel()).toBeNull();
		const afterClear = JSON.parse(await readFile(settingsPath, "utf8")) as Record<string, unknown>;
		expect(afterClear).toEqual({
			defaultProvider: "anthropic",
			"pi-research": { sourceDir: "sources" },
		});
	});

	it("removes empty pi-research object when clearing and refuses corrupt settings.json", async () => {
		const agentDir = await mkdtemp(join(tmpdir(), "drone-search-model-"));
		dirs.push(agentDir);
		const settingsPath = join(agentDir, "settings.json");
		const service = new ModelSettingsService(join(agentDir, "drone", "model-prefs.json"), agentDir);

		expect(await service.setSearchModel("openai/gpt-4o-mini")).toBe("openai/gpt-4o-mini");
		expect(await service.setSearchModel(null)).toBeNull();
		expect(JSON.parse(await readFile(settingsPath, "utf8"))).toEqual({});

		await writeFile(settingsPath, "{not-valid-json");
		await expect(service.setSearchModel("deepseek/deepseek-flash")).rejects.toThrow("corrupt settings.json");
	});
});
