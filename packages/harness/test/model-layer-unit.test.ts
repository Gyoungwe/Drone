/**
 * Model layer (T768d): Jev entry classification with its cache, outbound whitelist and scrub, the D4 turn
 * fallback and settings resolution (briefs are in briefs-unit.test.ts). Fake registry and fake
 * host only; every file lives in a temporary agentDir.
 */
import { existsSync, readdirSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ExtensionAPI, ModelRegistry } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { jevCacheFile, jevEntryDomains } from "../src/models/entry-domains.ts";
import {
	buildTurnRoutingMessage,
	type Classifier,
	classifyTurn,
	createJev,
	type JevAccess,
	PREVIOUS_USER_INTENT_LIMIT,
	TURN_TEXT_LIMIT,
} from "../src/models/jev.ts";
import { createModelLayer, modelHints } from "../src/models/layer.ts";
import { REDACTED, scrub } from "../src/models/scrub.ts";
import {
	MODEL_SETTINGS_CHANNEL,
	type ModelSettingsRequest,
	resolveModelSettings,
} from "../src/models/settings.ts";
import { classifyEntry } from "../src/router/classify.ts";
import { BODY_MARKER, SECRET, skillWithBody, tempDir } from "./helpers.ts";

function fakeJev(answer: { choice: string; confidence: number } | undefined) {
	const calls: { state: Record<string, string>; criteria: string[] }[] = [];
	const classify: Classifier = async (state, question) => {
		calls.push({ state: { ...state }, criteria: Object.keys(question.criteria) });
		return answer;
	};
	const jev: JevAccess = { classify, model: "typesafe/jev-latest" };
	return { jev, calls };
}

describe("outbound whitelist and scrub", () => {
	it("sends only kind, name and scrubbed description for an entry: no body, no secret", async () => {
		const dir = await tempDir();
		const entry = await skillWithBody(dir);
		const { jev, calls } = fakeJev({ choice: "figures-presentation", confidence: 0.9 });
		await jevEntryDomains(jev, [entry], dir);
		expect(calls).toHaveLength(1);
		expect(Object.keys(calls[0]?.state ?? {}).sort()).toEqual(["description", "kind", "name"]);
		const sent = JSON.stringify(calls);
		expect(sent).not.toContain(BODY_MARKER);
		expect(sent).not.toContain(SECRET);
		expect(sent).toContain(REDACTED);
	});

	it("sends the user's sentence alone, scrubbed and cut, for the turn fallback", async () => {
		const { jev, calls } = fakeJev({ choice: "single-cell-omics", confidence: 0.8 });
		const text = `看看这个 Bearer abcdefghijklmnop12345 ${"长".repeat(TURN_TEXT_LIMIT)}`;
		expect(await classifyTurn(jev, text, 0.6)).toEqual({ domain: "single-cell-omics", confidence: 0.8 });
		expect(Object.keys(calls[0]?.state ?? {})).toEqual(["message"]);
		const message = calls[0]?.state.message ?? "";
		expect(message.length).toBe(TURN_TEXT_LIMIT);
		expect(message.startsWith(`看看这个 Bearer ${REDACTED}`)).toBe(true);
		expect(calls[0]?.criteria).toContain("none");
	});

	it("gives no turn hint below the threshold, and preserves confident `none` as general (domain: null)", async () => {
		expect(
			await classifyTurn(fakeJev({ choice: "single-cell-omics", confidence: 0.59 }).jev, "随便问问", 0.6),
		).toBeUndefined();
		expect(
			await classifyTurn(fakeJev({ choice: "none", confidence: 0.59 }).jev, "随便问问", 0.6),
		).toBeUndefined();
		expect(await classifyTurn(fakeJev({ choice: "none", confidence: 0.99 }).jev, "随便问问", 0.6)).toEqual({
			domain: null,
			confidence: 0.99,
		});
	});

	it("redacts keys, assignments, URL credentials and random runs but keeps kebab names", () => {
		const text = `api_key: "abc" https://u:pw@host ghp_${"a1".repeat(12)} ${"Ab3".repeat(12)} scanpy-clustering-v2`;
		const out = scrub(text, 1000);
		expect(out).not.toMatch(/abc"|pw@|ghp_|Ab3Ab3/);
		expect(out).toContain("scanpy-clustering-v2");
		expect(scrub("x".repeat(50), 10)).toBe(`${"x".repeat(9)}…`);
	});
});

describe("Jev entry classification", () => {
	it("hits the fingerprint cache: unchanged entries are not asked again, changed ones are", async () => {
		const dir = await tempDir();
		const entry = await skillWithBody(dir);
		const { jev, calls } = fakeJev({ choice: "figures-presentation", confidence: 0.9 });
		const first = await jevEntryDomains(jev, [entry], dir);
		const second = await jevEntryDomains(jev, [entry], dir);
		expect(calls).toHaveLength(1);
		expect(second.get(entry.key)).toEqual(first.get(entry.key));
		await jevEntryDomains(jev, [{ ...entry, description: "Other text" }], dir);
		expect(calls).toHaveLength(2);
		await jevEntryDomains({ ...jev, model: "openrouter/typesafe/jev-1.14" }, [entry], dir);
		expect(calls).toHaveLength(3);
	});

	it("quarantines a corrupt cache and asks again", async () => {
		const dir = await tempDir();
		const entry = await skillWithBody(dir);
		await mkdir(join(dir, "drone"), { recursive: true });
		await writeFile(jevCacheFile(dir), "{ nope");
		const { jev, calls } = fakeJev({ choice: "figures-presentation", confidence: 0.9 });
		await jevEntryDomains(jev, [entry], dir);
		expect(calls).toHaveLength(1);
		expect(readdirSync(join(dir, "drone")).some((name) => name.includes(".corrupt-"))).toBe(true);
	});
});

describe("Jev fallback to the rule layer", () => {
	it("falls back to the rule layer below the threshold, and the threshold is configurable", async () => {
		const dir = await tempDir();
		const entry = await skillWithBody(dir);
		const layer = createModelLayer(dir);
		const registry = fakeRegistry({ choice: "bio-databases", confidence: 0.4 });
		const at = (threshold: number) => {
			layer.current = {
				registry,
				settings: { jev: { provider: "typesafe", model: "jev-latest", apiKey: "k" }, threshold },
			};
			return modelHints(layer, [entry], {}, dir);
		};
		const low = await at(0.6);
		expect(classifyEntry(entry, {}, low.get(entry.key))).toMatchObject({
			domain: "figures-presentation",
			domainSource: "rule",
		});
		const configured = await at(0.3);
		expect(classifyEntry(entry, {}, configured.get(entry.key))).toMatchObject({
			domain: "bio-databases",
			domainSource: "model",
		});
		expect(registry.classify).toHaveBeenCalledTimes(1);
	});

	it("is off without a key: no request, rule layer decides", async () => {
		const dir = await tempDir();
		const entry = await skillWithBody(dir);
		const registry = fakeRegistry({ choice: "bio-databases", confidence: 0.99 }, false);
		const settings = { jev: { provider: "typesafe", model: "jev-latest" }, threshold: 0.6 };
		expect(await createJev(registry, settings)).toBeUndefined();
		const layer = createModelLayer(dir);
		layer.current = { registry, settings };
		const hints = await modelHints(layer, [entry], {}, dir);
		expect(classifyEntry(entry, {}, hints.get(entry.key)).domainSource).toBe("rule");
		expect(registry.classify).not.toHaveBeenCalled();
		expect(existsSync(jevCacheFile(dir))).toBe(false);
	});

	it("falls back to rules without calling Jev when catalogClassify is false", async () => {
		const dir = await tempDir();
		const entry = await skillWithBody(dir);
		const registry = fakeRegistry({ choice: "bio-databases", confidence: 0.99 });
		const layer = createModelLayer(dir);
		layer.current = {
			registry,
			settings: {
				jev: { provider: "typesafe", model: "jev-latest", apiKey: "k", catalogClassify: false },
				threshold: 0.6,
			},
		};
		const hints = await modelHints(layer, [entry], {}, dir);
		expect(classifyEntry(entry, {}, hints.get(entry.key)).domainSource).toBe("rule");
		expect(registry.classify).not.toHaveBeenCalled();
	});

	it("falls back when the service is offline or times out", async () => {
		const dir = await tempDir();
		const entry = await skillWithBody(dir);
		const registry = fakeRegistry(undefined);
		const jev = await createJev(registry, {
			jev: { provider: "typesafe", model: "jev-latest", apiKey: "k" },
			threshold: 0.6,
		});
		if (!jev) throw new Error("expected jev");
		expect((await jevEntryDomains(jev, [entry], dir)).size).toBe(0);
		expect(await classifyTurn(jev, "随便问问", 0.6)).toBeUndefined();
	});
});

describe("Jev turn routing follow-up context", () => {
	it("attaches a scrubbed <=80-char previous user intent excerpt only for short referential follow-ups", async () => {
		const prevLong = `${"请基于当前差异表达结果表做确定性复核并走证据飞轮闭环验证，使用密码 token=secret-value-12345。".repeat(4)}`;
		const shortMsg = buildTurnRoutingMessage("继续闭环", prevLong);
		expect(
			shortMsg.startsWith(
				"Current turn (primary): 继续闭环\nPrior turn context (secondary, ignore if topic changed): ",
			),
		).toBe(true);
		const excerpt = shortMsg.split("Prior turn context (secondary, ignore if topic changed): ")[1] ?? "";
		expect(excerpt.length).toBeLessThanOrEqual(PREVIOUS_USER_INTENT_LIMIT);
		expect(shortMsg).not.toContain("secret-value-12345");
		expect(shortMsg).toContain(REDACTED);

		const longCurrent =
			"这是一个足够长的完整研究请求，明确说明要开展多组学通路富集分析与独立证据复核流程，并且总长度稳定超过八十个字符，因此不需要额外附带上一轮用户意图摘录以避免引入无关干扰。";
		expect(longCurrent.length).toBeGreaterThanOrEqual(80);
		expect(buildTurnRoutingMessage(longCurrent, prevLong)).toBe(longCurrent);
		expect(buildTurnRoutingMessage("jev路由一下", undefined)).toBe("jev路由一下");
		// Non-referential short utterance does NOT concatenate prior user intent
		expect(buildTurnRoutingMessage("jev路由一下", "帮我检查转录组差异表达胶囊并完成复核")).toBe(
			"jev路由一下",
		);

		const seen: Record<string, string>[] = [];
		const jev: JevAccess = {
			model: "typesafe/jev-latest",
			classify: async (state) => {
				seen.push({ ...state });
				return { choice: "single-cell-omics", confidence: 0.85 };
			},
		};
		const res = await classifyTurn(jev, "继续jev路由一下", 0.6, "帮我检查转录组差异表达胶囊并完成复核");
		expect(res).toEqual({ domain: "single-cell-omics", confidence: 0.85 });
		expect(seen).toEqual([
			{
				message:
					"Current turn (primary): 继续jev路由一下\nPrior turn context (secondary, ignore if topic changed): 帮我检查转录组差异表达胶囊并完成复核",
			},
		]);
	});
});

function fakeRegistry(answer: { choice: string; confidence: number } | undefined, hasKey = true) {
	const registry = {
		findOfType: vi.fn(() => ({ provider: "typesafe", id: "jev-latest" })),
		getApiKeyForProvider: vi.fn(async () => (hasKey ? "pi-key" : undefined)),
		classify: vi.fn(async () =>
			answer
				? {
						stopReason: "stop",
						answers: {
							domain: {
								type: "choice",
								choice: answer.choice,
								probabilities: {},
								confidence: answer.confidence,
							},
						},
					}
				: // Timed out or offline: whatever partial answer came back must not be used.
					{
						stopReason: "aborted",
						answers: {
							domain: { type: "choice", choice: "bio-databases", probabilities: {}, confidence: 0.99 },
						},
						errorMessage: "timeout",
					},
		),
	};
	return registry as unknown as ModelRegistry & typeof registry;
}

describe("model settings", () => {
	function fakePi(answer?: (request: ModelSettingsRequest) => void) {
		const listeners: ((data: unknown) => void)[] = [];
		if (answer) listeners.push((data) => answer(data as ModelSettingsRequest));
		return {
			events: {
				emit: (_channel: string, data: unknown) => {
					for (const listener of listeners) listener(data);
				},
			},
		} as unknown as ExtensionAPI;
	}

	it("uses the host's answer over router.json; no key in the answer means Jev off", () => {
		const file = { jevModel: "openrouter/typesafe/jev-1.14", jevThreshold: 0.7, summaryModel: "a/b" };
		expect(
			resolveModelSettings(
				fakePi((r) => r.answer({ jev: { apiKey: "user" }, summaryModel: "x/y" })),
				file,
			),
		).toEqual({
			jev: { provider: "typesafe", model: "jev-latest", apiKey: "user" },
			summary: { provider: "x", model: "y" },
			threshold: 0.7,
		});
		expect(
			resolveModelSettings(
				fakePi((r) => r.answer({})),
				file,
			).jev,
		).toBeUndefined();
		expect(resolveModelSettings(fakePi(), file)).toEqual({
			jev: { provider: "openrouter", model: "typesafe/jev-1.14" },
			summary: { provider: "a", model: "b" },
			threshold: 0.7,
		});
		expect(resolveModelSettings(fakePi(), {}).threshold).toBe(0.6);
	});

	it("rejects a late answer", async () => {
		const late: { error?: unknown } = {};
		const pi = fakePi((request) => {
			void Promise.resolve().then(() => {
				try {
					request.answer({});
				} catch (error) {
					late.error = error;
				}
			});
		});
		resolveModelSettings(pi, {});
		await Promise.resolve();
		await Promise.resolve();
		expect(String(late.error)).toContain(MODEL_SETTINGS_CHANNEL);
	});

	it("preserves per-point catalogClassify and turnRouting booleans from host settings", () => {
		const resolved = resolveModelSettings(
			fakePi((r) => r.answer({ jev: { apiKey: "user", catalogClassify: false, turnRouting: false } })),
			{},
		);
		expect(resolved.jev).toEqual({
			provider: "typesafe",
			model: "jev-latest",
			apiKey: "user",
			catalogClassify: false,
			turnRouting: false,
		});
	});
});
