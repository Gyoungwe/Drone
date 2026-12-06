import { CONTEXT_RECALL_CUSTOM_TYPE } from "@drone/shared";
import { describe, expect, it } from "vitest";
import { MemoryStore } from "../../memory/store";
import { makeMemoryExtension } from "./memory";

describe("memory extension context-recall entry", () => {
	it("emits drone-context-recall entry when memory or knowledge hits, and stays silent on zero hits", async () => {
		const store = new MemoryStore(":memory:");
		try {
			store.add({
				projectId: "p1",
				sessionId: "s1",
				sourceKey: "c1",
				kind: "change",
				title: "修改 plot.R",
				body: "",
			});
			const entries: Array<{ customType: string; data: unknown }> = [];
			const handlers: Record<string, (event: unknown, ctx: unknown) => unknown> = {};
			const pi = {
				on: (name: string, fn: (event: unknown, ctx: unknown) => unknown) => (handlers[name] = fn),
				registerTool: () => undefined,
				appendEntry: (customType: string, data: unknown) => entries.push({ customType, data }),
			};
			(
				makeMemoryExtension({
					store,
					projectId: "p1",
					durableMemory: async () => ({
						text: "# 长期记忆\n## 本项目记忆\n- **绘图口径** [fact]：Arial 字体",
						count: 1,
					}),
					relatedKnowledge: async () => [
						{ path: "tximport-release-vignette", title: "tximport 指南", text: "使用 tximport 汇总计数" },
					],
				}) as { factory: (pi: never) => void }
			).factory(pi as never);
			const ctx = {
				sessionManager: { getSessionId: () => "s2" },
				isProjectTrusted: () => true,
				model: { id: "m" },
			};
			const sections: Record<string, string> = {};
			await handlers.before_agent_start?.(
				{ messageType: "user", prompt: "画图", systemPrompt: "base", systemPromptOptions: { sections } },
				ctx,
			);
			expect(entries).toEqual([
				{
					customType: CONTEXT_RECALL_CUSTOM_TYPE,
					data: {
						durableCount: 1,
						observationCount: 1,
						knowledgeCount: 1,
						memoryTitles: ["绘图口径", "修改 plot.R"],
						knowledgeItems: [{ path: "tximport-release-vignette", title: "tximport 指南" }],
					},
				},
			]);

			const zeroEntries: Array<{ customType: string; data: unknown }> = [];
			const zeroHandlers: Record<string, (event: unknown, ctx: unknown) => unknown> = {};
			const zeroStore = new MemoryStore(":memory:");
			try {
				(
					makeMemoryExtension({
						store: zeroStore,
						projectId: "p-empty",
						durableMemory: async () => ({ text: "", count: 0 }),
						relatedKnowledge: async () => [],
					}) as { factory: (pi: never) => void }
				).factory({
					on: (name: string, fn: (event: unknown, ctx: unknown) => unknown) => (zeroHandlers[name] = fn),
					registerTool: () => undefined,
					appendEntry: (customType: string, data: unknown) => zeroEntries.push({ customType, data }),
				} as never);
				await zeroHandlers.before_agent_start?.(
					{
						messageType: "user",
						prompt: "你好",
						systemPrompt: "base",
						systemPromptOptions: { sections: {} },
					},
					ctx,
				);
				expect(zeroEntries).toEqual([]);
			} finally {
				zeroStore.close();
			}
		} finally {
			store.close();
		}
	});
});
