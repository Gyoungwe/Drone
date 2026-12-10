import type { ModelRegistry } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import {
	MEMORY_PROPOSAL_MAX_TOKENS,
	MEMORY_PROPOSAL_SUMMARY_TIMEOUT_MS,
	parseMemoryProposalSummary,
	summarizeMemoryProposal,
} from "./memory-proposal-summary.ts";
import { extractMemoryProposalDraft } from "./recall-telemetry.ts";

const EMPTY_SETTINGS = { threshold: 0.7 };

function makeFakeRegistry(
	models: Record<string, { provider: string; id: string }>,
	responder: (
		model: { provider: string; id: string },
		userText: string,
		maxTokens: number,
	) => Promise<string>,
): ModelRegistry {
	return {
		find: (provider: string, id: string) => models[`${provider}/${id}`],
		complete: async (
			model: { provider: string; id: string },
			req: { messages: Array<{ content: string }> },
			opts: { maxTokens: number },
		) => ({
			stopReason: "stop",
			content: [
				{ type: "text", text: await responder(model, req.messages[0]?.content ?? "", opts.maxTokens) },
			],
		}),
	} as unknown as ModelRegistry;
}

describe("memory-proposal-summary", () => {
	it("distills structured title and bullet takeaways via summary model and double-scrubs secrets", async () => {
		const complete = vi.fn(async (_systemPrompt: string, userPrompt: string) => {
			expect(userPrompt).not.toContain("sk-ant-api03-secretvalue1234567890");
			return JSON.stringify({
				suggestedTitle: "固定 R 绘图的字体与导出 DPI",
				suggestedContent: [
					"- 所有多面板图统一使用 Helvetica 7pt 并导出 300 DPI PDF。",
					"- 避免混用默认 sans 字体以免投稿前返工（token sk-proj-abcdef1234567890abcdef1234567890）。",
				].join("\n"),
			});
		});

		const draft = await summarizeMemoryProposal(
			undefined,
			EMPTY_SETTINGS,
			{
				userPrompt: "记住以后所有图都用 Helvetica 7pt 和 300 DPI，密钥 sk-ant-api03-secretvalue1234567890",
				assistantSummary: "好的，已记录投稿绘图规范。",
				toolsUsed: ["write"],
				worthMemory: true,
				worthVault: false,
			},
			{ complete },
		);

		expect(MEMORY_PROPOSAL_SUMMARY_TIMEOUT_MS).toBe(20_000);
		expect(complete).toHaveBeenCalledOnce();
		expect(draft).toMatchObject({ suggestedTitle: "固定 R 绘图的字体与导出 DPI" });
		expect(draft?.suggestedContent).toContain("- 所有多面板图统一使用 Helvetica 7pt");
		expect(draft?.suggestedContent).not.toContain("sk-proj-abcdef1234567890abcdef1234567890");
	});
});

describe("memory-proposal-summary fallback chain & rich Markdown", () => {
	it("falls back to active session model when settings.summary is unset and preserves rich structured Markdown", async () => {
		const longAssistantDetail = `${"背景：对比了 12 组 RNA-seq 样本的批次效应校正策略。".repeat(35)} 最终在 scripts/deseq2.R 中锁定 design = ~ batch + condition，padj < 0.05 且 |log2FC| >= 1。`;
		const richSummary = [
			"### 核心结论",
			"- RNA-seq 差异分析统一使用 DESeq2 且在设计矩阵中显式纳入 batch 协变量（design = ~ batch + condition）。",
			"- 显著性阈值锁定为 padj < 0.05 且 |log2FC| >= 1，避免仅按原始 p 值筛选引入假阳性。",
			"### 依据与路径",
			"- 对比 12 组样本后，纳入 batch 使 PCA 主成分分离度明显改善，相关脚本位于 scripts/deseq2.R。",
			"- 原始计数矩阵输入前不得做 TPM/FPKM 预归一化，直接传入 featureCounts 整数矩阵。",
			"### 适用边界",
			"- 若某批次仅包含单一处理组导致完全共线性，则需改用 ComBat-seq 预处理后再建模。",
		].join("\n");
		let observedUserText = "";
		let observedMaxTokens = 0;
		const registry = makeFakeRegistry(
			{ "anthropic/claude-sonnet-4": { provider: "anthropic", id: "claude-sonnet-4" } },
			async (_model, userText, maxTokens) => {
				observedUserText = userText;
				observedMaxTokens = maxTokens;
				return JSON.stringify({
					suggestedTitle: "RNA-seq 差异分析统一纳入 batch 协变量与阈值规范",
					suggestedContent: richSummary,
				});
			},
		);

		const draft = await summarizeMemoryProposal(
			registry,
			EMPTY_SETTINGS,
			{
				userPrompt: "把这次 RNA-seq 差异分析和批次校正的最终规范沉淀下来，包含脚本路径和边界条件。",
				assistantSummary: longAssistantDetail,
				toolsUsed: ["read", "edit", "bash"],
				worthMemory: true,
				worthVault: true,
			},
			{ fallbackModel: { provider: "anthropic", model: "claude-sonnet-4" } },
		);

		// 1800 字中文正文 + 标题 + JSON 转义不得被 maxTokens 截断（T916 review 回归）
		expect(observedMaxTokens).toBe(MEMORY_PROPOSAL_MAX_TOKENS);
		expect(observedMaxTokens).toBeGreaterThanOrEqual(Math.ceil((60 + 1_800) * 1.5));
		expect(observedUserText).toContain("scripts/deseq2.R");
		expect(draft).toMatchObject({ suggestedTitle: "RNA-seq 差异分析统一纳入 batch 协变量与阈值规范" });
		expect(draft?.suggestedContent).toContain("### 核心结论");
		expect(draft?.suggestedContent).toContain("### 适用边界");
		expect((draft?.suggestedContent ?? "").length).toBeGreaterThan(220);
	});
});

describe("memory-proposal-summary fallback guards", () => {
	it("skips tiny/local boolean classifier models and refuses a raw-text draft", async () => {
		const responder = vi.fn(async () => '{"suggestedTitle":"should not run","suggestedContent":"- nope"}');
		const registry = makeFakeRegistry(
			{
				"laya-local/laya-0.8b": { provider: "laya-local", id: "laya-0.8b" },
				"typesafe/jev-latest": { provider: "typesafe", id: "jev-latest" },
				"ollama/qwen3-0.6b": { provider: "ollama", id: "qwen3-0.6b" },
			},
			responder,
		);
		const input = {
			userPrompt: "Keep ATAC-seq FRiP >= 0.25 for all QC runs.",
			assistantSummary: "Recorded FRiP >= 0.25 as the default QC cutoff. Reject libraries below 0.20.",
			worthMemory: true,
			worthVault: false,
		};

		for (const fallbackModel of [
			{ provider: "laya-local", model: "laya-0.8b" },
			{ provider: "typesafe", model: "jev-latest" },
			{ provider: "ollama", model: "qwen3-0.6b" },
		]) {
			const draft = await summarizeMemoryProposal(registry, EMPTY_SETTINGS, input, { fallbackModel });
			expect(draft).toBeUndefined();
		}
		expect(responder).not.toHaveBeenCalled();
	});

	it("falls back from a failing settings.summary model to the active session model", async () => {
		const called: string[] = [];
		const registry = makeFakeRegistry(
			{
				"openai/gpt-4o-mini": { provider: "openai", id: "gpt-4o-mini" },
				"anthropic/claude-sonnet-4": { provider: "anthropic", id: "claude-sonnet-4" },
			},
			async (model) => {
				called.push(`${model.provider}/${model.id}`);
				if (model.provider === "openai") throw new Error("missing api key");
				return JSON.stringify({
					suggestedTitle: "构建前先跑 typecheck 与 arch 检查",
					suggestedContent: "- 每次提交前先跑 npm run typecheck 与 npm run check:arch。",
				});
			},
		);

		const draft = await summarizeMemoryProposal(
			registry,
			{ threshold: 0.7, summary: { provider: "openai", model: "gpt-4o-mini" } },
			{
				userPrompt: "记住提交前的检查顺序",
				assistantSummary: "先跑 typecheck 再跑 check:arch。",
				worthMemory: true,
				worthVault: false,
			},
			{ fallbackModel: { provider: "anthropic", model: "claude-sonnet-4" } },
		);

		expect(called).toEqual(["openai/gpt-4o-mini", "anthropic/claude-sonnet-4"]);
		expect(draft).toMatchObject({ suggestedTitle: "构建前先跑 typecheck 与 arch 检查" });
	});
});

describe("memory-proposal-summary resilience & parsing", () => {
	it("skips the proposal when summary model is unconfigured, times out, or returns invalid output", async () => {
		const input = {
			userPrompt: "Prefer vitest over jest in this repo.",
			assistantSummary: "Switched test scripts to vitest.",
			worthMemory: true,
			worthVault: false,
		};
		// Unconfigured summary model
		const noModel = await summarizeMemoryProposal(undefined, EMPTY_SETTINGS, input);
		expect(noModel).toBeUndefined();

		// Timeout (including a late rejection after timeout must not cause unhandledRejection)
		let rejectLate: ((err: Error) => void) | undefined;
		const lateRejectPromise = new Promise<string>((_resolve, reject) => {
			rejectLate = reject;
		});
		const timedOut = await summarizeMemoryProposal(undefined, EMPTY_SETTINGS, input, {
			timeoutMs: 15,
			complete: () => lateRejectPromise,
		});
		expect(timedOut).toBeUndefined();
		rejectLate?.(new Error("late failure after timeout"));
		await new Promise((resolve) => setTimeout(resolve, 10));

		// Error thrown
		const errored = await summarizeMemoryProposal(undefined, EMPTY_SETTINGS, input, {
			complete: async () => {
				throw new Error("network down");
			},
		});
		expect(errored).toBeUndefined();

		// Malformed output
		const malformed = await summarizeMemoryProposal(undefined, EMPTY_SETTINGS, input, {
			complete: async () => "not json and no structured sections",
		});
		expect(malformed).toBeUndefined();
	});

	it("never uses the user's raw prompt as a fallback title", () => {
		expect(extractMemoryProposalDraft("张泽民", "")).toEqual({});
		expect(extractMemoryProposalDraft("继续", "已确认分析采用 DESeq2。").suggestedTitle).toBe(
			"已确认分析采用 DESeq2。",
		);
	});

	it("parses fenced JSON and two-section fallback format while clamping lengths", () => {
		const fenced = parseMemoryProposalSummary(
			'```json\n{"suggestedTitle":"Use pnpm for monorepo builds","suggestedContent":["- Always run pnpm -r build before tagging","- Cuts CI time by 40%"]}\n```',
		);
		expect(fenced).toEqual({
			suggestedTitle: "Use pnpm for monorepo builds",
			suggestedContent: "- Always run pnpm -r build before tagging\n- Cuts CI time by 40%",
		});

		const twoSection = parseMemoryProposalSummary(
			"TITLE: 统一使用中文回复\nCONTENT:\n- 本仓库协作说明要求全程中文沟通\n- 提交前必须过全量门禁",
		);
		expect(twoSection).toEqual({
			suggestedTitle: "统一使用中文回复",
			suggestedContent: "- 本仓库协作说明要求全程中文沟通\n- 提交前必须过全量门禁",
		});
	});
});
