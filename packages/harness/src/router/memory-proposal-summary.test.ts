import { describe, expect, it, vi } from "vitest";
import { parseMemoryProposalSummary, summarizeMemoryProposal } from "./memory-proposal-summary.ts";
import { extractMemoryProposalDraft } from "./recall-telemetry.ts";

const EMPTY_SETTINGS = { threshold: 0.7 };

describe("memory-proposal-summary", () => {
	it("distills title and 1-3 bullet takeaways via lightweight summary model and double-scrubs secrets", async () => {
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

		expect(complete).toHaveBeenCalledOnce();
		expect(draft.suggestedTitle).toBe("固定 R 绘图的字体与导出 DPI");
		expect(draft.suggestedContent).toContain("- 所有多面板图统一使用 Helvetica 7pt");
		expect(draft.suggestedContent).not.toContain("sk-proj-abcdef1234567890abcdef1234567890");
	});

	it("falls back safely to extractMemoryProposalDraft when summary model is unconfigured, times out, or returns invalid output", async () => {
		const input = {
			userPrompt: "Prefer vitest over jest in this repo.",
			assistantSummary: "Switched test scripts to vitest.",
			worthMemory: true,
			worthVault: false,
		};
		const expectedFallback = extractMemoryProposalDraft(input.userPrompt, input.assistantSummary);

		// Unconfigured summary model
		const noModel = await summarizeMemoryProposal(undefined, EMPTY_SETTINGS, input);
		expect(noModel).toEqual(expectedFallback);

		// Timeout (including a late rejection after timeout must not cause unhandledRejection)
		let rejectLate: ((err: Error) => void) | undefined;
		const lateRejectPromise = new Promise<string>((_resolve, reject) => {
			rejectLate = reject;
		});
		const timedOut = await summarizeMemoryProposal(undefined, EMPTY_SETTINGS, input, {
			timeoutMs: 15,
			complete: () => lateRejectPromise,
		});
		expect(timedOut).toEqual(expectedFallback);
		rejectLate?.(new Error("late failure after timeout"));
		await new Promise((resolve) => setTimeout(resolve, 10));

		// Error thrown
		const errored = await summarizeMemoryProposal(undefined, EMPTY_SETTINGS, input, {
			complete: async () => {
				throw new Error("network down");
			},
		});
		expect(errored).toEqual(expectedFallback);

		// Malformed output
		const malformed = await summarizeMemoryProposal(undefined, EMPTY_SETTINGS, input, {
			complete: async () => "not json and no structured sections",
		});
		expect(malformed).toEqual(expectedFallback);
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
