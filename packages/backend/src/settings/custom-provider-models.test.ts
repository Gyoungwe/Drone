import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { buildCustomProviderEntry } from "./custom-provider-models";
import { SettingsService } from "./settings";

describe("buildCustomProviderEntry (P0-5)", () => {
	it("preserves per-model compat, extra fields, and input:[text,image] across saves", () => {
		const existing = {
			baseUrl: "http://10.126.126.5:8080/v1",
			api: "openai-completions",
			models: [
				{
					id: "qwen4-35b-a3b",
					name: "Qwen4 35B A3B",
					reasoning: true,
					contextWindow: 65536,
					input: ["text", "image"],
					compat: { thinkingFormat: "qwen", supportsReasoningEffort: true },
					thinkingLevelMap: { off: "none", low: "low" },
				},
			],
		};

		const updated = buildCustomProviderEntry(
			{
				id: "strata",
				name: "Strata Local",
				baseUrl: "http://10.126.126.5:8080/v1",
				api: "openai-completions",
				models: [{ id: "qwen4-35b-a3b", contextWindow: 131072, imageInput: true }],
			},
			existing,
		);

		expect(updated.models).toEqual([
			{
				id: "qwen4-35b-a3b",
				name: "Qwen4 35B A3B",
				reasoning: true,
				contextWindow: 131072,
				input: ["text", "image"],
				compat: { thinkingFormat: "qwen", supportsReasoningEffort: true },
				thinkingLevelMap: { off: "none", low: "low" },
			},
		]);
	});

	it("preserves input:[text,image] when imageInput is omitted and removes it when explicitly false", () => {
		const existing = {
			models: [
				{
					id: "qwen4-vl",
					input: ["text", "image"],
					compat: { thinkingFormat: "qwen" },
				},
			],
		};

		const omitted = buildCustomProviderEntry(
			{
				id: "strata",
				baseUrl: "http://127.0.0.1:8080/v1",
				api: "openai-completions",
				models: [{ id: "qwen4-vl" }],
			},
			existing,
		);
		expect(omitted.models).toEqual([
			{ id: "qwen4-vl", input: ["text", "image"], compat: { thinkingFormat: "qwen" } },
		]);

		const disabled = buildCustomProviderEntry(
			{
				id: "strata",
				baseUrl: "http://127.0.0.1:8080/v1",
				api: "openai-completions",
				models: [{ id: "qwen4-vl", imageInput: false }],
			},
			existing,
		);
		expect(disabled.models).toEqual([{ id: "qwen4-vl", compat: { thinkingFormat: "qwen" } }]);
	});
});

describe("SettingsService.updateCustomProvider (P0-5)", () => {
	it("preserves per-model compat and vision input on disk", async () => {
		const dir = mkdtempSync(join(tmpdir(), "drone-p05-"));
		const prev = process.env.PI_CODING_AGENT_DIR;
		process.env.PI_CODING_AGENT_DIR = dir;
		try {
			writeFileSync(
				join(dir, "models.json"),
				JSON.stringify({
					providers: {
						strata: {
							baseUrl: "http://10.126.126.5:8080/v1",
							api: "openai-completions",
							models: [
								{
									id: "qwen4-35b-a3b",
									reasoning: true,
									input: ["text", "image"],
									compat: { thinkingFormat: "qwen" },
								},
							],
						},
					},
				}),
			);
			const runtime = {
				refresh: async () => ({ aborted: false, errors: new Map() }),
			} as unknown as ModelRuntime;
			const svc = new SettingsService(async () => runtime);

			await svc.updateCustomProvider({
				id: "strata",
				baseUrl: "http://10.126.126.5:8081/v1",
				api: "openai-completions",
				models: [{ id: "qwen4-35b-a3b", contextWindow: 65536 }],
			});

			const saved = JSON.parse(readFileSync(join(dir, "models.json"), "utf8"));
			expect(saved.providers.strata.models).toEqual([
				{
					id: "qwen4-35b-a3b",
					reasoning: true,
					contextWindow: 65536,
					input: ["text", "image"],
					compat: { thinkingFormat: "qwen" },
				},
			]);
		} finally {
			process.env.PI_CODING_AGENT_DIR = prev;
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
