import type { ModelPrefs, ProviderInfo } from "@drone/shared";
import { describe, expect, it } from "vitest";
import type { ModelRuntime } from "../session-engine/engine";
import type { ModelSettingsService } from "../settings/models";
import type { SettingsService } from "../settings/settings";
import { type SessionModelsHost, SessionModelsService } from "./session-models";

describe("SessionModelsService whitelist", () => {
	it("returns only credentialed checked models and hides models added by later syncs", async () => {
		const providers: ProviderInfo[] = [
			{
				id: "relay",
				name: "Relay",
				custom: true,
				configured: true,
				models: [
					{ id: "checked", name: "Checked" },
					{ id: "new-upstream-model", name: "New upstream model" },
				],
			},
			{
				id: "no-key",
				name: "No key",
				custom: true,
				configured: false,
				models: [{ id: "checked", name: "Checked" }],
			},
		];
		const prefs: ModelPrefs = {
			hiddenModels: {},
			hiddenProviders: ["relay"],
			shownModels: ["relay/checked"],
			subagentModels: {},
			subagentThinking: {},
			backgroundReviewerModel: false,
		};
		const host: SessionModelsHost = {
			settings: { listProviders: async () => providers } as unknown as SettingsService,
			getModelPrefsService: () => ({ getPrefs: async () => prefs }) as unknown as ModelSettingsService,
			getModelRuntime: async () => ({ getModel: () => undefined }) as unknown as ModelRuntime,
		};

		const models = await new SessionModelsService(host).listModels();

		expect(models.map((model) => `${model.provider}/${model.id}`)).toEqual(["relay/checked"]);
	});
});
