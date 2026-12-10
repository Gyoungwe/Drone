import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isModelHidden } from "@drone/shared";
import { afterEach, describe, expect, it } from "vitest";
import { ModelPrefsService } from "./model-prefs";

const tempDirs: string[] = [];

function makeConfigPath(): string {
	const dir = mkdtempSync(join(tmpdir(), "drone-model-prefs-policy-"));
	tempDirs.push(dir);
	return join(dir, "model-prefs.json");
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

describe("Google AI Ultra default-hide-all model policy", () => {
	it("whitelists an exact subscription model under the T918 provider policy", async () => {
		const service = new ModelPrefsService(makeConfigPath());
		await service.setProviderHidden("google-ai-ultra", true);

		const prefs = await service.setModelHidden("google-ai-ultra", "gemini-4-neon", false);

		expect(isModelHidden(prefs, "google-ai-ultra", "gemini-4-neon")).toBe(false);
		expect(isModelHidden(prefs, "google-ai-ultra", "gemini-4-carbon")).toBe(true);
		expect(prefs.shownModels).toEqual(["google-ai-ultra/gemini-4-neon"]);
	});
});

describe("Provider default-hide-all model policy", () => {
	it("auto-hides newly synced models after setProviderHidden(true), allows individual whitelist, and exits cleanly", async () => {
		const path = makeConfigPath();
		const service = new ModelPrefsService(path);

		// 1. Enter default-hide-all mode for openrouter
		const hiddenPrefs = await service.setProviderHidden("openrouter", true);
		expect(hiddenPrefs.hiddenProviders).toEqual(["openrouter"]);
		expect(hiddenPrefs.shownModels).toBeUndefined();
		expect(isModelHidden(hiddenPrefs, "openrouter", "existing-model")).toBe(true);
		// Newly synced model not seen before is automatically hidden
		expect(isModelHidden(hiddenPrefs, "openrouter", "brand-new-synced-model")).toBe(true);
		expect(await service.isModelHidden("openrouter", "brand-new-synced-model")).toBe(true);

		// 2. Whitelist a single model while keeping default-hide-all active
		const allowedPrefs = await service.setModelHidden("openrouter", "claude-sonnet", false);
		expect(allowedPrefs.hiddenProviders).toEqual(["openrouter"]);
		expect(allowedPrefs.shownModels).toEqual(["openrouter/claude-sonnet"]);
		expect(isModelHidden(allowedPrefs, "openrouter", "claude-sonnet")).toBe(false);
		expect(isModelHidden(allowedPrefs, "openrouter", "another-new-model")).toBe(true);

		// 3. Re-hide the whitelisted model
		const rehiddenPrefs = await service.setModelHidden("openrouter", "claude-sonnet", true);
		expect(rehiddenPrefs.shownModels).toBeUndefined();
		expect(isModelHidden(rehiddenPrefs, "openrouter", "claude-sonnet")).toBe(true);

		// 4. Show all exits default-hide-all mode and clears blacklist
		const shownAllPrefs = await service.setProviderHidden("openrouter", false);
		expect(shownAllPrefs.hiddenProviders).toBeUndefined();
		expect(shownAllPrefs.shownModels).toBeUndefined();
		expect(isModelHidden(shownAllPrefs, "openrouter", "brand-new-synced-model")).toBe(false);
	});

	it("stays backward-compatible with legacy model-prefs.json containing only hiddenModels", async () => {
		const path = makeConfigPath();
		writeFileSync(
			path,
			JSON.stringify({
				hiddenModels: { anthropic: ["claude-legacy"] },
				subagentModels: {},
				subagentThinking: {},
				backgroundReviewerModel: false,
			}),
		);
		const service = new ModelPrefsService(path);
		const prefs = await service.getPrefs();
		expect(prefs.hiddenProviders).toBeUndefined();
		expect(prefs.shownModels).toBeUndefined();
		expect(isModelHidden(prefs, "anthropic", "claude-legacy")).toBe(true);
		expect(isModelHidden(prefs, "anthropic", "claude-new")).toBe(false);
	});

	it("turns an explicit checked-model batch into a strict whitelist for future syncs", async () => {
		const path = makeConfigPath();
		writeFileSync(
			path,
			JSON.stringify({
				hiddenModels: { openrouter: ["legacy-hidden"] },
				subagentModels: {},
				subagentThinking: {},
				backgroundReviewerModel: false,
			}),
		);
		const service = new ModelPrefsService(path);

		const prefs = await service.setModelsHidden("openrouter", ["claude-sonnet", "gemini-pro"], false);

		expect(prefs.hiddenProviders).toEqual(["openrouter"]);
		expect(prefs.shownModels).toEqual(["openrouter/claude-sonnet", "openrouter/gemini-pro"]);
		expect(prefs.hiddenModels.openrouter).toBeUndefined();
		expect(isModelHidden(prefs, "openrouter", "claude-sonnet")).toBe(false);
		expect(isModelHidden(prefs, "openrouter", "legacy-hidden")).toBe(true);
		expect(isModelHidden(prefs, "openrouter", "new-upstream-model")).toBe(true);
	});
});
