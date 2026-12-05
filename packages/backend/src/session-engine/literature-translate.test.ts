import { describe, expect, it, vi } from "vitest";
import {
	LITERATURE_TRANSLATE_MAX_CHARS,
	type LiteratureTranslateRuntime,
	parseTranslationPayload,
	translateLiteratureSelection,
} from "./literature-translate";

function makeModel(provider: string, id: string) {
	return { provider, id };
}

function makeRuntime(
	models: Record<string, { provider: string; id: string }>,
	replyText: string,
	available?: Array<{ provider: string; id: string }>,
) {
	const completeSimple = vi.fn(async () => ({
		stopReason: "stop" as const,
		content: [{ type: "text" as const, text: replyText }],
	}));
	const runtime: LiteratureTranslateRuntime = {
		getModel: (provider, id) => models[`${provider}/${id}`],
		completeSimple: completeSimple as unknown as LiteratureTranslateRuntime["completeSimple"],
		...(available ? { getAvailable: async () => available as never } : {}),
	};
	return { runtime, completeSimple };
}

describe("literature-translate", () => {
	it("uses explicit translationModel first and returns structured translation + terms", async () => {
		const { runtime, completeSimple } = makeRuntime(
			{
				"deepseek/deepseek-chat": makeModel("deepseek", "deepseek-chat"),
				"anthropic/claude-haiku": makeModel("anthropic", "claude-haiku"),
			},
			JSON.stringify({
				translation: "TOX 驱动 CD8+ T 细胞耗竭（BH FDR < 0.01）。",
				terms: [{ term: "TOX", meaning: "胸腺细胞选择相关高迁移率族蛋白，T 细胞耗竭核心转录因子" }],
			}),
		);

		const res = await translateLiteratureSelection(
			{
				getRuntime: async () => runtime,
				getTranslationModelRef: async () => "deepseek/deepseek-chat",
				getSummaryModelRef: async () => "anthropic/claude-haiku",
				getPrimaryModelRef: async () => "openai/gpt-4o",
			},
			{ text: "TOX drives CD8+ T-cell exhaustion (BH FDR < 0.01).", mode: "translate", title: "Nature 2025" },
		);

		expect(res.modelUsed).toBe("deepseek/deepseek-chat");
		expect(res.translation).toContain("TOX");
		expect(res.terms).toEqual([
			{ term: "TOX", meaning: "胸腺细胞选择相关高迁移率族蛋白，T 细胞耗竭核心转录因子" },
		]);
		expect(completeSimple).toHaveBeenCalledTimes(1);
	});

	it("throws explicitly when configured translationModel is missing (no silent fallback)", async () => {
		const { runtime } = makeRuntime(
			{ "anthropic/claude-haiku": makeModel("anthropic", "claude-haiku") },
			'{"translation":"ok","terms":[]}',
		);

		await expect(
			translateLiteratureSelection(
				{
					getRuntime: async () => runtime,
					getTranslationModelRef: async () => "deepseek/deleted-model",
					getSummaryModelRef: async () => "anthropic/claude-haiku",
				},
				{ text: "PDCD1 expression increased.", mode: "translate" },
			),
		).rejects.toThrow("deepseek/deleted-model");
	});
});

describe("literature-translate fallback and boundaries", () => {
	it("falls back through summaryModel -> primaryModel -> first available model", async () => {
		const { runtime: r1 } = makeRuntime(
			{
				"anthropic/claude-haiku": makeModel("anthropic", "claude-haiku"),
				"openai/gpt-4o": makeModel("openai", "gpt-4o"),
			},
			'{"translation":"摘要模型翻译","terms":[]}',
		);
		const res1 = await translateLiteratureSelection(
			{
				getRuntime: async () => r1,
				getTranslationModelRef: async () => null,
				getSummaryModelRef: async () => "anthropic/claude-haiku",
				getPrimaryModelRef: async () => "openai/gpt-4o",
			},
			{ text: "scRNA-seq pseudo-bulk analysis", mode: "translate" },
		);
		expect(res1.modelUsed).toBe("anthropic/claude-haiku");

		const { runtime: r2 } = makeRuntime(
			{ "openai/gpt-4o": makeModel("openai", "gpt-4o") },
			'{"translation":"主模型精解","terms":[]}',
		);
		const res2 = await translateLiteratureSelection(
			{
				getRuntime: async () => r2,
				getTranslationModelRef: async () => null,
				getSummaryModelRef: async () => undefined,
				getPrimaryModelRef: async () => "openai/gpt-4o",
			},
			{ text: "DESeq2 Wald test with BH FDR", mode: "explain" },
		);
		expect(res2.modelUsed).toBe("openai/gpt-4o");

		const { runtime: r3 } = makeRuntime({}, "Plain fallback text", [makeModel("google", "gemini-flash")]);
		const res3 = await translateLiteratureSelection(
			{
				getRuntime: async () => r3,
				getTranslationModelRef: async () => null,
				getSummaryModelRef: async () => undefined,
				getPrimaryModelRef: async () => null,
			},
			{ text: "log2FC > 1.5", mode: "translate" },
		);
		expect(res3.modelUsed).toBe("google/gemini-flash");
		expect(res3.translation).toBe("Plain fallback text");
		expect(res3.terms).toEqual([]);
	});
});

describe("literature-translate input boundaries and JSON parsing", () => {
	it("rejects empty text and truncates over-long passages at 4,000 chars", async () => {
		const { runtime, completeSimple } = makeRuntime(
			{ "openai/gpt-4o": makeModel("openai", "gpt-4o") },
			'{"translation":"截断翻译","terms":[]}',
		);
		const deps = {
			getRuntime: async () => runtime,
			getTranslationModelRef: async () => null,
			getSummaryModelRef: async () => undefined,
			getPrimaryModelRef: async () => "openai/gpt-4o",
		};

		await expect(translateLiteratureSelection(deps, { text: "   ", mode: "translate" })).rejects.toThrow(
			"empty",
		);

		const longText = "A".repeat(LITERATURE_TRANSLATE_MAX_CHARS + 500);
		await translateLiteratureSelection(deps, { text: longText, mode: "translate" });
		const sentPayload = (
			completeSimple.mock.calls[0] as unknown as [unknown, { messages: Array<{ content: string }> }]
		)[1];
		expect(sentPayload.messages[0]?.content.length).toBe(LITERATURE_TRANSLATE_MAX_CHARS);
	});

	it("parses fenced JSON and degrades gracefully to plain text when JSON is malformed", () => {
		expect(
			parseTranslationPayload(
				'```json\n{"translation":"译文","terms":[{"term":"BH FDR","meaning":"错误发现率"}]}\n```',
			),
		).toEqual({
			translation: "译文",
			terms: [{ term: "BH FDR", meaning: "错误发现率" }],
		});
		expect(parseTranslationPayload("直接返回的纯文本学术翻译")).toEqual({
			translation: "直接返回的纯文本学术翻译",
			terms: [],
		});
	});

	it("rejects invalid mode/targetLanguage and aborts hung requests on timeout", async () => {
		let capturedSignal: AbortSignal | undefined;
		const hangingRuntime: LiteratureTranslateRuntime = {
			getModel: () => makeModel("openai", "gpt-4o"),
			completeSimple: vi.fn(
				async (_model, _ctx, opts?: { signal?: AbortSignal }) =>
					new Promise((_resolve, reject) => {
						capturedSignal = opts?.signal;
						opts?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
					}),
			) as unknown as LiteratureTranslateRuntime["completeSimple"],
		};
		const deps = {
			getRuntime: async () => hangingRuntime,
			getTranslationModelRef: async () => null,
			getSummaryModelRef: async () => undefined,
			getPrimaryModelRef: async () => "openai/gpt-4o",
			timeoutMs: 25,
		};

		await expect(
			translateLiteratureSelection(deps, { text: "TOX", mode: "invalid" as never }),
		).rejects.toThrow(/Unsupported literature translation mode/);
		await expect(
			translateLiteratureSelection(deps, {
				text: "TOX",
				mode: "translate",
				targetLanguage: "fr" as never,
			}),
		).rejects.toThrow(/Unsupported literature target language/);

		await expect(translateLiteratureSelection(deps, { text: "TOX", mode: "translate" })).rejects.toThrow(
			/timed out/,
		);
		expect(capturedSignal?.aborted).toBe(true);
	});
});
