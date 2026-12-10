import { CONTEXT_RECALL_CUSTOM_TYPE } from "@drone/shared";
import { RECALL_CANDIDATES_CHANNEL, type RecallCandidatesRequest } from "@gyoungwe/drone-harness";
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
	const eventHandlers = new Map<string, Array<(event: unknown) => void>>();
	const pi = {
		events: {
			on: (name: string, handler: (event: unknown) => void) => {
				const listeners = eventHandlers.get(name) ?? [];
				listeners.push(handler);
				eventHandlers.set(name, listeners);
				return () => undefined;
			},
			emit: (name: string, event: unknown) => {
				for (const handler of eventHandlers.get(name) ?? []) handler(event);
			},
		},
		on: (name: string, fn: (event: unknown, ctx: unknown) => unknown) => (handlers[name] = fn),
		registerTool: () => undefined,
		appendEntry: (customType: string, data: unknown) => entries.push({ customType, data }),
	};
	(makeMemoryExtension(opts) as { factory: (pi: never) => void }).factory(pi as never);
	return { entries, handlers, events: pi.events };
}

describe("memory extension recall telemetry", () => {
	it("passes first-turn backend counts through the recall candidate channel", async () => {
		const store = new MemoryStore(":memory:");
		try {
			store.add({
				projectId: "p1",
				sessionId: "s1",
				sourceKey: "c1",
				kind: "change",
				title: "继续分析 plot.R",
				body: "",
			});
			const { events } = bindMemoryExtension({
				store,
				projectId: "p1",
				durableMemory: async () => ({ text: "# 长期记忆\n- **绘图口径** [fact]：Arial", count: 1 }),
				relatedKnowledge: async () => [],
			});
			let stats: unknown;
			const pending: Promise<unknown>[] = [];
			const request: RecallCandidatesRequest = {
				v: 1,
				query: "继续分析",
				memoryQuery: "继续分析",
				sessionId: "s2",
				projectTrusted: true,
				needVault: false,
				needSessionRecall: false,
				needTemporal: false,
				limit: 12,
				add: () => undefined,
				setMemoryStats: (value) => {
					stats = value;
				},
				waitUntil: (work) => pending.push(work),
			};
			events.emit(RECALL_CANDIDATES_CHANNEL, request);
			await Promise.all(pending);
			expect(stats).toEqual({ durableCount: 1, observationCount: 1, knowledgeCount: 0 });
		} finally {
			store.close();
		}
	});
});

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
			// Must wait until turn_start (after user message is appended) so ProcessBlock stays below the user bubble.
			expect(entries).toEqual([]);
			await handlers.turn_start?.({}, mockCtx);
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
			// Subsequent turns do not emit again.
			await handlers.turn_start?.({}, mockCtx);
			expect(entries).toHaveLength(1);
		} finally {
			store.close();
		}
	});
});

describe("memory extension reopened session guard", () => {
	it("skips duplicate recall entry when reopening a session that already has history", async () => {
		const store = new MemoryStore(":memory:");
		try {
			const { entries, handlers } = bindMemoryExtension({
				store,
				projectId: "p-reopen",
				durableMemory: async () => ({
					text: "# 长期记忆\n- **绘图口径** [fact]：Arial 字体",
					count: 1,
				}),
			});
			const reopenedCtx = {
				...mockCtx,
				sessionManager: {
					getSessionId: () => "s-reopen",
					getBranch: () => [{ type: "message" }],
				},
			};
			await handlers.before_agent_start?.(
				{ messageType: "user", prompt: "继续", systemPrompt: "base", systemPromptOptions: { sections: {} } },
				reopenedCtx,
			);
			await handlers.turn_start?.({}, reopenedCtx);
			expect(entries).toEqual([]);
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
