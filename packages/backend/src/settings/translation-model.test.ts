import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readSearchModel, writeSearchModel } from "./search-model";
import { readTranslationModel, writeTranslationModel } from "./translation-model";

const tempDirs: string[] = [];

function makeAgentDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "drone-translation-model-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

describe("translation-model settings persistence", () => {
	it("returns null when settings.json does not exist, then writes, reads, and clears cleanly", async () => {
		const dir = makeAgentDir();
		expect(await readTranslationModel(dir)).toBeNull();

		expect(await writeTranslationModel(dir, " deepseek/deepseek-chat ")).toBe("deepseek/deepseek-chat");
		expect(await readTranslationModel(dir)).toBe("deepseek/deepseek-chat");

		const raw = JSON.parse(await readFile(join(dir, "settings.json"), "utf8")) as Record<string, unknown>;
		expect(raw).toEqual({ drone: { translationModel: "deepseek/deepseek-chat" } });

		expect(await writeTranslationModel(dir, null)).toBeNull();
		expect(await readTranslationModel(dir)).toBeNull();
		const afterClear = JSON.parse(await readFile(join(dir, "settings.json"), "utf8")) as Record<
			string,
			unknown
		>;
		expect(afterClear).toEqual({});
	});

	it("preserves sibling sections and keys in settings.json", async () => {
		const dir = makeAgentDir();
		writeFileSync(
			join(dir, "settings.json"),
			JSON.stringify({ "pi-research": { searchModel: "deepseek/deepseek-flash" }, drone: { theme: "ink" } }),
		);

		await writeTranslationModel(dir, "anthropic/claude-3-5-haiku");
		const withModel = JSON.parse(await readFile(join(dir, "settings.json"), "utf8")) as Record<
			string,
			unknown
		>;
		expect(withModel).toEqual({
			"pi-research": { searchModel: "deepseek/deepseek-flash" },
			drone: { theme: "ink", translationModel: "anthropic/claude-3-5-haiku" },
		});

		await writeTranslationModel(dir, "");
		const cleared = JSON.parse(await readFile(join(dir, "settings.json"), "utf8")) as Record<string, unknown>;
		expect(cleared).toEqual({
			"pi-research": { searchModel: "deepseek/deepseek-flash" },
			drone: { theme: "ink" },
		});
	});

	it("rejects invalid provider/model refs and refuses to overwrite corrupt settings.json", async () => {
		const dir = makeAgentDir();
		await expect(writeTranslationModel(dir, "not-a-model-ref")).rejects.toThrow("provider/model");
		await expect(writeTranslationModel(dir, "provider/with space")).rejects.toThrow("provider/model");

		writeFileSync(join(dir, "settings.json"), "{ broken json");
		expect(await readTranslationModel(dir)).toBeNull();
		await expect(writeTranslationModel(dir, "openai/gpt-4o-mini")).rejects.toThrow("corrupt settings.json");
	});

	it("serializes concurrent writes to settings.json without lost updates or readback mismatches", async () => {
		const dir = makeAgentDir();
		writeFileSync(join(dir, "settings.json"), JSON.stringify({ theme: "paper" }), "utf8");

		await Promise.all([
			writeSearchModel(dir, "deepseek/deepseek-flash"),
			writeTranslationModel(dir, "anthropic/claude-3-5-haiku"),
		]);

		expect(await readSearchModel(dir)).toBe("deepseek/deepseek-flash");
		expect(await readTranslationModel(dir)).toBe("anthropic/claude-3-5-haiku");
		const saved = JSON.parse(await readFile(join(dir, "settings.json"), "utf8")) as Record<string, unknown>;
		expect(saved).toEqual({
			theme: "paper",
			"pi-research": { searchModel: "deepseek/deepseek-flash" },
			drone: { translationModel: "anthropic/claude-3-5-haiku" },
		});
	});
});
