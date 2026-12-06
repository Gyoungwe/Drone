import { CONTEXT_RECALL_CUSTOM_TYPE } from "@drone/shared";
import { describe, expect, it } from "vitest";
import { MemoryStore } from "../../memory/store";
import { makeMemoryExtension } from "./memory";

const mockCtx = {
	sessionManager: { getSessionId: () => "s2" },
	isProjectTrusted: () => true,
	model: { id: "m" },
};

function bindMemoryExtension(opts: Parameters<typeof makeMemoryExtension>[0]) {
	const entries: Array<{ customType: string; data: unknown }> = [];
	const handlers: Record<string, (event: unknown, ctx: unknown) => unknown> = {};
	const pi = {
		on: (name: string, fn: (event: unknown, ctx: unknown) => unknown) => (handlers[name] = fn),
		registerTool: () => undefined,
		appendEntry: (customType: string, data: unknown) => entries.push({ customType, data }),
	};
	(makeMemoryExtension(opts) as { factory: (pi: never) => void }).factory(pi as never);
	return { entries, handlers };
}

describe("memory extension context-recall entry", () => {
	it("emits drone-context-recall entry when memory or knowledge hits", async () => {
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
			const { entries, handlers } = bindMemoryExtension({
				store,
				projectId: "p1",
				durableMemory: async () => ({
					text: "# 长期记忆\n## 本项目记忆\n- **绘图口径** [fact]：Arial 字体",
					count: 1,
				}),
				relatedKnowledge: async () => [
					{ path: "tximport-release-vignette", title: "tximport 指南", text: "使用 tximport 汇总计数" },
				],
			});
			await handlers.before_agent_start?.(
				{ messageType: "user", prompt: "画图", systemPrompt: "base", systemPromptOptions: { sections: {} } },
				mockCtx,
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
		} finally {
			store.close();
		}
	});

	it("stays silent on zero hits", async () => {
		const zeroStore = new MemoryStore(":memory:");
		try {
			const { entries, handlers } = bindMemoryExtension({
				store: zeroStore,
				projectId: "p-empty",
				durableMemory: async () => ({ text: "", count: 0 }),
				relatedKnowledge: async () => [],
			});
			await handlers.before_agent_start?.(
				{ messageType: "user", prompt: "你好", systemPrompt: "base", systemPromptOptions: { sections: {} } },
				mockCtx,
			);
			expect(entries).toEqual([]);
		} finally {
			zeroStore.close();
		}
	});
});
