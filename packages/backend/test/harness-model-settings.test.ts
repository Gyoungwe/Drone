import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createEventBus, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import { MODEL_SETTINGS_CHANNEL, resolveModelSettings } from "../../harness/src/models/settings.ts";
import { createDecisionStore, JEV_OFFICIAL_BASE_URL } from "../src/decisions/store";
import {
	answerHarnessModelSettings,
	HARNESS_MODEL_SETTINGS_CHANNEL,
	readHarnessModelSettings,
} from "../src/extensions/harness-model-settings";

// T770: the host answers the harness's model-settings request on each session's own bus, with the
// user's Jev key and summary model, and never lets the harness fall back to Pi's credentials.

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const agentDir = () => {
	const dir = mkdtempSync(join(tmpdir(), "drone-harness-models-"));
	dirs.push(dir);
	return dir;
};
const piOn = (bus: ReturnType<typeof createEventBus>) => ({ events: bus }) as unknown as ExtensionAPI;
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("harness model settings (host side)", () => {
	it("uses the harness's own channel", () => {
		expect(HARNESS_MODEL_SETTINGS_CHANNEL).toBe(MODEL_SETTINGS_CHANNEL);
	});

	it("gives Jev only when the decision model is on and its key is stored, plus the summary model", async () => {
		const dir = agentDir();
		const store = createDecisionStore(() => dir);
		const summary = async () => "deepseek/deepseek-flash";
		expect(await readHarnessModelSettings(() => dir, summary)).toEqual({
			summaryModel: "deepseek/deepseek-flash",
		});
		await store.writeKey("sk-user-key", JEV_OFFICIAL_BASE_URL);
		expect((await readHarnessModelSettings(() => dir, summary)).jev).toBeUndefined();
		await store.writeSettings({
			enabled: true,
			points: {
				catalogClassify: false,
				turnRouting: true,
				routineScreening: true,
				recallGate: true,
				recallRerank: true,
				memoryWriteGate: true,
			},
			corpusCaptureEnabled: false,
			resolvedModel: "jev-1.14.0",
		});
		expect(
			await readHarnessModelSettings(
				() => dir,
				async () => undefined,
			),
		).toEqual({
			jev: {
				model: "typesafe/jev-latest",
				apiKey: "sk-user-key",
				catalogClassify: false,
				turnRouting: true,
				recallGate: true,
				recallRerank: true,
				memoryWriteGate: true,
				resolvedModel: "jev-1.14.0",
			},
		});
		// Nothing but the decision files and auth.json: the key is not copied anywhere else.
		const files = readdirSync(dir, { recursive: true })
			.map((entry) => String(entry).replaceAll("\\", "/"))
			.sort();
		expect(files).toEqual(["auth.json", "drone", "drone/decision-model.json"]);
		expect(readFileSync(join(dir, "drone", "decision-model.json"), "utf8")).not.toContain("sk-user-key");
	});

	it("answers only its own session's bus; the harness resolves the host settings, not Pi's", async () => {
		const mine = createEventBus();
		const other = createEventBus();
		const host = { jev: { model: "typesafe/jev-latest", apiKey: "sk-user-key" }, summaryModel: "p/m" };
		answerHarnessModelSettings(mine, async () => host);
		// Before the first read lands the answer is empty: Jev off, still the host's answer.
		expect(resolveModelSettings(piOn(mine), { jevModel: "typesafe/other" }).jev).toBeUndefined();
		await settle();
		const resolved = resolveModelSettings(piOn(mine), {});
		expect(resolved.jev).toEqual({ provider: "typesafe", model: "jev-latest", apiKey: "sk-user-key" });
		expect(resolved.summary).toEqual({ provider: "p", model: "m" });
		// A bus without the host answer is plain Pi: router.json's model and Pi's own credentials.
		expect(resolveModelSettings(piOn(other), {}).jev?.apiKey).toBeUndefined();
	});
});

describe("harness model settings selectedModel pass-through", () => {
	it("forwards concrete selectedModel as both model and resolvedModel, and falls back to JEV_MODEL_ALIAS when unset", async () => {
		const dir = agentDir();
		const store = createDecisionStore(() => dir);
		await store.writeKey("sk-user-key", JEV_OFFICIAL_BASE_URL);
		await store.writeSettings({
			enabled: true,
			points: {
				catalogClassify: true,
				turnRouting: true,
				routineScreening: false,
				recallGate: true,
				recallRerank: true,
				memoryWriteGate: true,
			},
			corpusCaptureEnabled: false,
			resolvedModel: "jev-1.14.0",
			selectedModel: "jev-preview",
		});

		const concrete = await readHarnessModelSettings(
			() => dir,
			async () => undefined,
		);
		expect(concrete).toEqual({
			jev: {
				model: "typesafe/jev-preview",
				apiKey: "sk-user-key",
				catalogClassify: true,
				turnRouting: true,
				recallGate: true,
				recallRerank: true,
				memoryWriteGate: true,
				resolvedModel: "jev-preview",
			},
		});

		await store.writeSettings({
			enabled: true,
			points: {
				catalogClassify: true,
				turnRouting: true,
				routineScreening: false,
				recallGate: true,
				recallRerank: true,
				memoryWriteGate: true,
			},
			corpusCaptureEnabled: false,
			resolvedModel: "jev-1.14.0",
			selectedModel: "jev-latest",
		});
		const alias = await readHarnessModelSettings(
			() => dir,
			async () => undefined,
		);
		expect(alias).toEqual({
			jev: {
				model: "typesafe/jev-latest",
				apiKey: "sk-user-key",
				catalogClassify: true,
				turnRouting: true,
				recallGate: true,
				recallRerank: true,
				memoryWriteGate: true,
				resolvedModel: "jev-1.14.0",
			},
		});
	});
});
