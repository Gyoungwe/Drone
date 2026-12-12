import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SessionEngine } from "../session-engine/engine";
import {
	applyModelOverride,
	customProviderIds,
	describeModel,
	ModelUsageIndex,
	sumSessionUsage,
} from "./provider-model-overrides";
import { SettingsService } from "./settings";

const assistantLine = (provider: string, model: string, totalTokens: number) =>
	JSON.stringify({
		type: "message",
		message: { role: "assistant", provider, model, usage: { totalTokens } },
	});

describe("applyModelOverride", () => {
	it("writes builtin overrides under modelOverrides and prunes empty objects on reset", () => {
		const providers: Record<string, unknown> = { openai: { apiKey: "sk-pi" } };
		applyModelOverride(providers, {
			providerId: "openai",
			modelId: "gpt-5",
			imageInput: true,
			contextWindow: 200_000,
		});
		expect(providers.openai).toEqual({
			apiKey: "sk-pi",
			modelOverrides: { "gpt-5": { input: ["text", "image"], contextWindow: 200_000 } },
		});
		applyModelOverride(providers, {
			providerId: "openai",
			modelId: "gpt-5",
			imageInput: null,
			contextWindow: null,
		});
		expect(providers.openai).toEqual({ apiKey: "sk-pi" });

		const fresh: Record<string, unknown> = {};
		applyModelOverride(fresh, { providerId: "anthropic", modelId: "claude", imageInput: false });
		applyModelOverride(fresh, { providerId: "anthropic", modelId: "claude", imageInput: null });
		expect(fresh).toEqual({});
	});

	it("patches custom model definitions in place and drops redundant overrides", () => {
		const providers: Record<string, unknown> = {
			relay: {
				baseUrl: "https://relay/v1",
				models: [{ id: "m1", contextWindow: 64_000 }],
				modelOverrides: { m1: { contextWindow: 1 } },
			},
		};
		applyModelOverride(providers, {
			providerId: "relay",
			modelId: "m1",
			imageInput: true,
			contextWindow: 1_000_000,
		});
		expect(providers.relay).toEqual({
			baseUrl: "https://relay/v1",
			models: [{ id: "m1", contextWindow: 1_000_000, input: ["text", "image"] }],
		});
	});

	it("rejects out-of-range context windows", () => {
		expect(() => applyModelOverride({}, { providerId: "openai", modelId: "x", contextWindow: 100 })).toThrow(
			/contextWindow/,
		);
		expect(() => applyModelOverride({}, { providerId: "openai", modelId: "x", maxTokens: 0.5 })).toThrow(
			/maxTokens/,
		);
	});

	it("keeps context and image overrides scoped to one model under a provider", () => {
		const providers: Record<string, unknown> = {};
		applyModelOverride(providers, {
			providerId: "antigravity",
			modelId: "gemini-4-neon",
			contextWindow: 1_500_000,
			imageInput: false,
		});
		expect(providers).toEqual({
			antigravity: {
				modelOverrides: { "gemini-4-neon": { contextWindow: 1_500_000, input: ["text"] } },
			},
		});
	});
});

describe("describeModel / customProviderIds", () => {
	it("reports runtime effective values, override marker and usage", () => {
		const info = describeModel(
			{
				id: "gpt-5",
				name: "GPT-5",
				reasoning: true,
				contextWindow: 400_000,
				maxTokens: 128_000,
				input: ["text", "image"],
			},
			{ modelOverrides: { "gpt-5": { contextWindow: 400_000 } } },
			new Map([["openai/gpt-5", 4321]]),
			"openai",
		);
		expect(info).toEqual({
			id: "gpt-5",
			name: "GPT-5",
			reasoning: true,
			contextWindow: 400_000,
			maxTokens: 128_000,
			imageInput: true,
			hasOverride: true,
			usageTokens: 4321,
		});
		expect(describeModel({ id: "a", name: "A" }, undefined, new Map(), "x")).toEqual({
			id: "a",
			name: "A",
			reasoning: false,
			imageInput: false,
		});
	});

	it("keeps builtin entries holding only overrides out of the custom set", () => {
		const ids = customProviderIds(
			{ openai: { modelOverrides: { a: {} } }, anthropic: { baseUrl: "https://x" }, relay: {} },
			new Set(["openai", "anthropic"]),
		);
		expect([...ids].sort()).toEqual(["anthropic", "relay"]);
	});
});

describe("ModelUsageIndex", () => {
	let dir: string;
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "drone-usage-"));
	});
	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	it("sums assistant usage per provider/model, skipping corrupt and non-assistant lines", () => {
		const text = [
			assistantLine("openai", "gpt-5", 100),
			"{broken",
			JSON.stringify({
				message: { role: "user", provider: "openai", model: "gpt-5", usage: { totalTokens: 9 } },
			}),
			assistantLine("openai", "gpt-5", 50),
			assistantLine("deepseek", "chat", 0),
		].join("\n");
		expect([...sumSessionUsage(text)]).toEqual([["openai/gpt-5", 150]]);
	});

	it("caches per file, rereads appended files, and honours the byte cap", async () => {
		const project = join(dir, "--proj--");
		mkdirSync(project);
		const file = join(project, "a.jsonl");
		writeFileSync(file, `${assistantLine("openai", "gpt-5", 10)}\n`);
		writeFileSync(join(project, "huge.jsonl"), `${assistantLine("openai", "gpt-5", 999)}\n`.repeat(20));
		const index = new ModelUsageIndex(() => dir, { maxFiles: 10, maxFileBytes: 600 });
		expect((await index.collect()).get("openai/gpt-5")).toBe(10);

		writeFileSync(file, `${assistantLine("openai", "gpt-5", 10)}\n${assistantLine("openai", "gpt-5", 5)}\n`);
		utimesSync(file, new Date(), new Date(Date.now() + 5000));
		expect((await index.collect()).get("openai/gpt-5")).toBe(15);
		await expect(new ModelUsageIndex(() => join(dir, "missing")).collect()).resolves.toEqual(new Map());
	});
});

describe("SettingsService model overrides", () => {
	let dir: string;
	let prevAgentDir: string | undefined;
	const model = { id: "gpt-5", name: "GPT-5", contextWindow: 400_000, maxTokens: 1000, input: ["text"] };
	const runtime = {
		getProviders: () => [{ id: "openai", name: "OpenAI", auth: {} }],
		getProviderAuthStatus: () => ({ configured: true }),
		getModels: () => [model],
		getModel: (provider: string, id: string) => (provider === "openai" && id === "gpt-5" ? model : undefined),
		refresh: async () => ({ aborted: false, errors: new Map() }),
	} as unknown as ModelRuntime;
	const svc = new SettingsService(async () => runtime);
	const readModels = () => JSON.parse(readFileSync(join(dir, "models.json"), "utf8"));

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "drone-overrides-"));
		prevAgentDir = process.env.PI_CODING_AGENT_DIR;
		process.env.PI_CODING_AGENT_DIR = dir;
	});
	afterEach(() => {
		process.env.PI_CODING_AGENT_DIR = prevAgentDir;
		rmSync(dir, { recursive: true, force: true });
	});

	it("persists overrides, keeps the provider official and reports usage", async () => {
		mkdirSync(join(dir, "sessions", "--p--"), { recursive: true });
		writeFileSync(join(dir, "sessions", "--p--", "s.jsonl"), `${assistantLine("openai", "gpt-5", 77)}\n`);
		await svc.setProviderModelOverride({ providerId: "openai", modelId: "gpt-5", imageInput: true });
		if (process.platform !== "win32") expect(statSync(join(dir, "models.json")).mode & 0o777).toBe(0o600);
		expect(readModels().providers.openai).toEqual({
			modelOverrides: { "gpt-5": { input: ["text", "image"] } },
		});
		const [provider] = await svc.listProviders();
		expect(provider?.custom).toBe(false);
		expect(provider?.models[0]).toMatchObject({ id: "gpt-5", hasOverride: true, usageTokens: 77 });
		await expect(svc.setProviderModelOverride({ providerId: "openai", modelId: "nope" })).rejects.toThrow(
			/模型不存在/,
		);
	});

	it("clearing a builtin baseUrl keeps modelOverrides", async () => {
		writeFileSync(
			join(dir, "models.json"),
			JSON.stringify({
				providers: {
					openai: { baseUrl: "https://relay/v1", modelOverrides: { "gpt-5": { contextWindow: 2048 } } },
				},
			}),
		);
		await svc.setProviderBaseUrl("openai", "");
		expect(readModels().providers.openai).toEqual({ modelOverrides: { "gpt-5": { contextWindow: 2048 } } });
	});
});

describe("Antigravity CLI model override persistence", () => {
	let dir: string;
	let prevAgentDir: string | undefined;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "drone-agy-overrides-"));
		prevAgentDir = process.env.PI_CODING_AGENT_DIR;
		process.env.PI_CODING_AGENT_DIR = dir;
	});
	afterEach(() => {
		if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
		rmSync(dir, { recursive: true, force: true });
	});

	it("survives refresh and restart without changing sibling CLI models", async () => {
		const entry = join(dir, "catalog.provider.mjs");
		writeFileSync(
			entry,
			`export default pi=>pi.registerProvider("antigravity",{
api:"openai-completions",baseUrl:"https://example.invalid",apiKey:"fixture",
models:["gemini-4-carbon","gemini-4-neon"].map(id=>({id,name:id,input:["text"],reasoning:true,contextWindow:128000,maxTokens:8000,cost:{input:0,output:0,cacheRead:0,cacheWrite:0}}))
})`,
		);
		const runtime = await new SessionEngine(() => [entry]).getModelRuntime();
		const carbonBefore = runtime.getModel("antigravity", "gemini-4-carbon");
		expect(runtime.getModel("antigravity", "gemini-4-neon")).toBeDefined();
		expect(carbonBefore).toBeDefined();
		const carbonFields = {
			contextWindow: carbonBefore?.contextWindow,
			input: carbonBefore?.input,
		};
		const settings = new SettingsService(async () => runtime);

		await settings.setProviderModelOverride({
			providerId: "antigravity",
			modelId: "gemini-4-neon",
			contextWindow: 1_500_000,
			imageInput: false,
		});

		const saved = JSON.parse(readFileSync(join(dir, "models.json"), "utf8"));
		expect(saved.providers.antigravity.modelOverrides["gemini-4-neon"]).toEqual({
			contextWindow: 1_500_000,
			input: ["text"],
		});
		expect(runtime.getModel("antigravity", "gemini-4-neon")).toMatchObject({
			contextWindow: 1_500_000,
			input: ["text"],
		});
		expect(runtime.getModel("antigravity", "gemini-4-carbon")).toMatchObject(carbonFields);

		const restartedRuntime = await new SessionEngine(() => [entry]).getModelRuntime();
		expect(restartedRuntime.getModel("antigravity", "gemini-4-neon")).toMatchObject({
			contextWindow: 1_500_000,
			input: ["text"],
		});
		expect(restartedRuntime.getModel("antigravity", "gemini-4-carbon")).toMatchObject(carbonFields);
	});
});
