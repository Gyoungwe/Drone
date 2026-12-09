/** Plain-Pi contract tests for the model layer (T768d): Jev with the user's key, the D4 turn fallback. */
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import type { ExtensionFactory, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";
import { MODEL_SETTINGS_CHANNEL, type ModelSettingsRequest } from "../src/index.ts";
import { setup } from "./sdk-session.ts";

/** Fake Drone host answering the model-settings request with the user's Jev key. */
function jevHost(
	apiKey: string,
	points?: { catalogClassify?: boolean; turnRouting?: boolean },
): ExtensionFactory {
	return (pi) => {
		pi.events.on(MODEL_SETTINGS_CHANNEL, (data) =>
			(data as ModelSettingsRequest).answer({ jev: { apiKey, ...points } }),
		);
	};
}

type ClassifyArgs = Parameters<ModelRuntime["classify"]>;

/** Stubs Jev on the runtime: entry questions get `entry`, the turn question gets `turn`; calls are recorded. */
function stubJev(runtime: ModelRuntime, entry: number, turn: { choice: string; confidence: number }) {
	const calls: { state: Record<string, unknown>; apiKey?: string }[] = [];
	vi.spyOn(runtime, "classify").mockImplementation(async (...[model, context, options]: ClassifyArgs) => {
		calls.push({ state: context.state, apiKey: options?.apiKey });
		const isTurn = "message" in context.state;
		const answer = isTurn ? turn : { choice: "bio-databases", confidence: entry };
		return {
			api: model.api,
			provider: model.provider,
			model: model.id,
			timestamp: Date.now(),
			stopReason: "stop",
			answers: { domain: { type: "choice", probabilities: {}, ...answer } },
		};
	});
	return calls;
}

const VAGUE = "请帮我想想下一步怎么做";

it("D4: with the user's key, only the user's sentence goes to Jev when the rule layer cannot tell", async () => {
	const { session, faux, runtime, indexDir } = await setup([jevHost("user-key")]);
	const calls = stubJev(runtime, 0.3, { choice: "single-cell-omics", confidence: 0.8 });
	faux.setResponses([fauxAssistantMessage("earlier answer"), fauxAssistantMessage("ok")]);
	await session.prompt("先打个招呼");
	await session.prompt(VAGUE);
	const turnCalls = calls.filter((call) => "message" in call.state);
	expect(turnCalls.map((call) => call.state)).toEqual([
		{ message: "先打个招呼" },
		{ message: `${VAGUE}\n上一轮用户意图摘录：先打个招呼` },
	]);
	expect(JSON.stringify(turnCalls)).not.toContain("earlier answer");
	expect(calls.every((call) => call.apiKey === "user-key")).toBe(true);
	const entryStates = calls.filter((call) => "kind" in call.state).map((call) => call.state);
	expect(entryStates.every((state) => Object.keys(state).sort().join() === "description,kind,name")).toBe(
		true,
	);
	const hints = session.messages.filter((message) => message.role === "custom");
	expect(hints.at(-1)).toMatchObject({
		details: { domains: ["single-cell-omics"], source: "jev", confidence: 0.8 },
	});
	expect(JSON.stringify(hints)).not.toContain(VAGUE);
	const index = await readFile(join(indexDir, "index.json"), "utf8");
	expect(index).not.toContain(VAGUE);
	expect(index).not.toMatch(/"domainSource": "model"/);
});

it("D2: a confident Jev answer places entries (source model) in background and the cache spares a forced reindex", async () => {
	const { session, faux, runtime, indexDir } = await setup([jevHost("user-key")]);
	const calls = stubJev(runtime, 0.9, { choice: "none", confidence: 0.9 });
	faux.setResponses([fauxAssistantMessage("ok")]);
	await session.prompt("帮我做单细胞聚类分析");
	// Background domain fill finishes and writes jev-domains.json; forced reindex reuses cache without extra classify calls.
	await vi.waitFor(() => expect(existsSync(join(dirname(indexDir), "jev-domains.json"))).toBe(true));
	const entryCalls = () => calls.filter((call) => !("message" in call.state)).length;
	const asked = entryCalls();
	expect(asked).toBeGreaterThan(0);
	expect(calls.some((call) => "message" in call.state)).toBe(false);
	await session.prompt("/capability-reindex");
	expect(entryCalls()).toBe(asked);
	const index = JSON.parse(await readFile(join(indexDir, "index.json"), "utf8")) as {
		entries: { key: string; domain: string; domainSource: string }[];
	};
	expect(index.entries.find((entry) => entry.key === "skill:volcano-plot-figures")).toMatchObject({
		domain: "bio-databases",
		domainSource: "model",
	});
	expect(index.entries.find((entry) => entry.key === "connector:zotero-library")?.domainSource).toBe(
		"declared",
	);
});

it("without a key nothing leaves: the rule layer decides and a vague turn gets no hint", async () => {
	const { session, faux, runtime, indexDir } = await setup();
	const classify = vi.spyOn(runtime, "classify");
	faux.setResponses([fauxAssistantMessage("ok")]);
	await session.prompt(VAGUE);
	expect(classify).not.toHaveBeenCalled();
	expect(session.messages.some((message) => message.role === "custom")).toBe(false);
	expect(await readFile(join(indexDir, "index.json"), "utf8")).not.toMatch(/"domainSource": "model"/);
});

it("skips Jev turn classification when turnRouting is false while keeping catalogClassify active", async () => {
	const { session, faux, runtime } = await setup([
		jevHost("user-key", { catalogClassify: true, turnRouting: false }),
	]);
	const calls = stubJev(runtime, 0.9, { choice: "single-cell-omics", confidence: 0.9 });
	faux.setResponses([fauxAssistantMessage("ok")]);
	await session.prompt(VAGUE);
	expect(calls.some((call) => !("message" in call.state))).toBe(true);
	expect(calls.some((call) => "message" in call.state)).toBe(false);
	expect(session.messages.some((message) => message.role === "custom")).toBe(false);
});

it("emits a general drone-route-hint (domains: []) when Jev classifies a general question as none", async () => {
	const prompt = "测试一下jev可用性，你什么时候会用上它";
	const { session, faux, runtime } = await setup([jevHost("user-key")]);
	const calls = stubJev(runtime, 0.3, { choice: "none", confidence: 0.95 });
	faux.setResponses([fauxAssistantMessage("ok")]);
	await session.prompt(prompt);
	const turnCalls = calls.filter((call) => "message" in call.state);
	expect(turnCalls.map((call) => call.state)).toEqual([{ message: prompt }]);
	const hints = session.messages.filter((message) => message.role === "custom");
	expect(hints).toHaveLength(1);
	expect(hints[0]).toMatchObject({
		customType: "drone-route-hint",
		content: "通用问答 · 无需展开专科生信工具域。",
		details: { v: 1, domains: [], source: "jev", confidence: 0.95, named: [] },
	});
	const expanded = session.sessionManager
		.getBranch()
		.filter((entry) => entry.type === "custom" && entry.customType === "drone-capability-expand");
	expect(expanded).toHaveLength(0);
});

it("passes bounded previous user intent on short follow-ups without leaking assistant text, and omits it on long turns", async () => {
	const { session, faux, runtime } = await setup([jevHost("user-key")]);
	const calls = stubJev(runtime, 0.3, { choice: "single-cell-omics", confidence: 0.86 });
	faux.setResponses([
		fauxAssistantMessage("SECRET_ASSISTANT_BODY_DO_NOT_SEND"),
		fauxAssistantMessage("ok-1"),
		fauxAssistantMessage("ok-2"),
	]);
	const firstPrompt = "我想把这篇RNA测序结果表做一遍确定性重算并整理证据胶囊、核验重放后再决定是否蒸馏技能";
	await session.prompt(firstPrompt);
	await session.prompt("继续闭环");
	const longPrompt =
		"这是一个超过八十个字符的独立长句提问，用来验证当当前输入已经足够完整且未命中强规则词时不会继续拼接上一轮用户意图摘录，从而保持最小出境上下文边界与清晰意图表达。";
	await session.prompt(longPrompt);

	const turnCalls = calls.filter((call) => "message" in call.state);
	expect(turnCalls).toHaveLength(2);
	expect(turnCalls[0]?.state).toEqual({
		message: `继续闭环\n上一轮用户意图摘录：${firstPrompt}`,
	});
	expect(turnCalls[1]?.state).toEqual({ message: longPrompt });
	expect(JSON.stringify(turnCalls)).not.toContain("SECRET_ASSISTANT_BODY_DO_NOT_SEND");
});

it("T886: host settings landing after session_start still classify the catalog on the next turn", async () => {
	// Drone answers `{}` until its first async settings read lands (slow for local Laya).
	const host = { ready: false };
	const late: ExtensionFactory = (pi) => {
		pi.events.on(MODEL_SETTINGS_CHANNEL, (data) =>
			(data as ModelSettingsRequest).answer(host.ready ? { jev: { apiKey: "user-key" } } : {}),
		);
	};
	const { session, faux, runtime, indexDir } = await setup([late]);
	const calls = stubJev(runtime, 0.9, { choice: "none", confidence: 0.9 });
	faux.setResponses([
		fauxAssistantMessage("one"),
		fauxAssistantMessage("two"),
		fauxAssistantMessage("three"),
	]);
	await session.prompt("帮我做单细胞聚类分析");
	expect(calls.some((call) => !("message" in call.state))).toBe(false);
	host.ready = true;
	await session.prompt("继续做单细胞聚类分析");
	await vi.waitFor(() => expect(existsSync(join(dirname(indexDir), "jev-domains.json"))).toBe(true));
	expect(calls.some((call) => !("message" in call.state))).toBe(true);
	await session.prompt("再确认一次单细胞聚类分析");
	const index = await readFile(join(indexDir, "index.json"), "utf8");
	expect(index).toMatch(/"domainSource": "model"/);
});
