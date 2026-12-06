import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ModelPrefsService } from "./model-prefs";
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
	it("persists only to drone/model-prefs.json and never writes shared settings.json", async () => {
		const dir = makeAgentDir();
		expect(await readTranslationModel(dir)).toBeNull();

		expect(await writeTranslationModel(dir, " deepseek/deepseek-chat ")).toBe("deepseek/deepseek-chat");
		expect(await readTranslationModel(dir)).toBe("deepseek/deepseek-chat");
		expect(existsSync(join(dir, "settings.json"))).toBe(false);

		const raw = JSON.parse(await readFile(join(dir, "drone", "model-prefs.json"), "utf8")) as Record<
			string,
			unknown
		>;
		expect(raw).toEqual({ translationModel: "deepseek/deepseek-chat" });

		expect(await writeTranslationModel(dir, null)).toBeNull();
		expect(await readTranslationModel(dir)).toBeNull();
		expect(existsSync(join(dir, "settings.json"))).toBe(false);
	});

	it("reads legacy settings.json read-only as fallback until overwritten or cleared in model-prefs.json", async () => {
		const dir = makeAgentDir();
		const legacyContent = JSON.stringify({ drone: { translationModel: "anthropic/claude-3-5-haiku" } });
		writeFileSync(join(dir, "settings.json"), legacyContent);

		expect(await readTranslationModel(dir)).toBe("anthropic/claude-3-5-haiku");
		expect(await readFile(join(dir, "settings.json"), "utf8")).toBe(legacyContent);

		// Clearing writes null to drone/model-prefs.json and never mutates settings.json
		expect(await writeTranslationModel(dir, "")).toBeNull();
		expect(await readTranslationModel(dir)).toBeNull();
		expect(await readFile(join(dir, "settings.json"), "utf8")).toBe(legacyContent);
	});

	it("rejects invalid provider/model refs and refuses to overwrite corrupt model-prefs.json", async () => {
		const dir = makeAgentDir();
		await expect(writeTranslationModel(dir, "not-a-model-ref")).rejects.toThrow("provider/model");
		await expect(writeTranslationModel(dir, "provider/with space")).rejects.toThrow("provider/model");

		mkdirSync(join(dir, "drone"), { recursive: true });
		writeFileSync(join(dir, "drone", "model-prefs.json"), "{ broken json");
		expect(await readTranslationModel(dir)).toBeNull();
		await expect(writeTranslationModel(dir, "openai/gpt-4o-mini")).rejects.toThrow();
	});

	it("accepts multi-slash provider/model IDs and survives ModelPrefsService cached writes", async () => {
		const dir = makeAgentDir();
		const prefs = new ModelPrefsService(join(dir, "drone", "model-prefs.json"));
		expect(await writeTranslationModel(dir, "openrouter/google/gemini-2.5-flash")).toBe(
			"openrouter/google/gemini-2.5-flash",
		);
		await prefs.getPrefs();
		expect(await writeTranslationModel(dir, "anthropic/claude-3-5-haiku")).toBe("anthropic/claude-3-5-haiku");
		await prefs.setModelHidden("openai", "gpt-4o", true);
		expect(await readTranslationModel(dir)).toBe("anthropic/claude-3-5-haiku");

		expect(await writeTranslationModel(dir, null)).toBeNull();
		await prefs.setModelHidden("openai", "gpt-4o", false);
		expect(await readTranslationModel(dir)).toBeNull();
	});
});
