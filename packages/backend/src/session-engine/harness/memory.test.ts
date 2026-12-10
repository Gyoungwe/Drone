import { RECALL_CANDIDATES_CHANNEL } from "@gyoungwe/drone-harness";
import { afterEach, describe, expect, it } from "vitest";
import { MemoryStore } from "../../memory/store";
import { makeMemoryExtension, observeToolResult, turnTranscript } from "./memory";
import { cleanMemoryText } from "./memory-recall";

let store: MemoryStore | undefined;
afterEach(() => {
	store?.close();
	store = undefined;
});

function memorySession(
	sessionId: string,
	projectTrusted = true,
	durableMemory?: () => Promise<{ text: string; count: number }>,
) {
	const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
	const eventHandlers = new Map<string, (event: unknown) => unknown>();
	const pi = {
		on: (name: string, handler: (event: unknown, ctx: unknown) => unknown) => handlers.set(name, handler),
		events: { on: (name: string, handler: (event: unknown) => unknown) => eventHandlers.set(name, handler) },
	};
	const extension = makeMemoryExtension({
		store: store as MemoryStore,
		projectId: "p1",
		...(durableMemory ? { durableMemory } : {}),
	});
	(extension as { factory: (api: never) => void }).factory(pi as never);
	const ctx = { sessionManager: { getSessionId: () => sessionId }, isProjectTrusted: () => projectTrusted };
	return {
		beforeStart: (event: unknown) => handlers.get("before_agent_start")?.(event, ctx),
		toolResult: (event: unknown) => handlers.get("tool_result")?.(event, ctx),
		request: (event: unknown) => eventHandlers.get(RECALL_CANDIDATES_CHANNEL)?.(event),
	};
}

it("captures only redacted observations in trusted projects", () => {
	store = new MemoryStore(":memory:");
	const trusted = memorySession("s1");
	trusted.beforeStart({ messageType: "user", prompt: "运行分析 key sk-abcdefghijklmnop123" });
	trusted.toolResult({
		toolCallId: "call-1",
		toolName: "write",
		input: { path: "analysis.R" },
		content: [],
	});
	memorySession("s2", false).toolResult({
		toolCallId: "call-2",
		toolName: "write",
		input: { path: "untrusted.R" },
		content: [],
	});
	expect(store.list("p1").map((item) => item.title)).toEqual(
		expect.arrayContaining(["运行分析 key [redacted token]", "修改 analysis.R"]),
	);
	expect(cleanMemoryText("保留 <private>病人姓名</private>", 100)).toBe("保留");
});

it("returns durable candidates and pre-compaction observations from the same session", async () => {
	store = new MemoryStore(":memory:");
	store.add(
		{
			projectId: "p1",
			sessionId: "s1",
			sourceKey: "old",
			kind: "change",
			title: "新辅助治疗肺肠轴靶标基因分析数据",
			body: "差异分析记录",
		},
		100,
	);
	store.add(
		{
			projectId: "p1",
			sessionId: "s1",
			sourceKey: "recent",
			kind: "change",
			title: "compaction 后的新观察",
			body: "差异分析",
		},
		300,
	);
	expect(
		store
			.search("p1", "肺肠轴靶标基因分析数据", {
				excludeSession: "s1",
				includeSessionBefore: 200,
				projectOnly: true,
			})
			.map((hit) => hit.title),
	).toContain("新辅助治疗肺肠轴靶标基因分析数据");
	const extension = memorySession("s1", true, async () => ({
		text: "## 本项目记忆\n- **分析口径** [fact]：使用项目内对照组\n## 全局记忆\n- **全局规则** [fact]：默认绘图字体为 Arial",
		count: 7,
	}));
	const candidates: Array<{ id: string; title?: string; projectScoped?: boolean }> = [];
	const waits: Promise<unknown>[] = [];
	let stats: unknown;
	extension.request({
		v: 1,
		query: "之前的分析用的哪些数据",
		memoryQuery: "肺肠轴靶标基因分析数据",
		sessionId: "s1",
		projectTrusted: true,
		activeSessionBefore: 200,
		includeMemory: true,
		needVault: false,
		needSessionRecall: false,
		needTemporal: false,
		limit: 12,
		add: (items: readonly { id: string; title?: string; projectScoped?: boolean }[]) =>
			candidates.push(...items),
		setMemoryStats: (value: unknown) => (stats = value),
		waitUntil: (promise: Promise<unknown>) => waits.push(promise),
	});
	await Promise.all(waits);
	expect(candidates).toEqual(
		expect.arrayContaining([
			expect.objectContaining({ title: "分析口径", projectScoped: true }),
			expect.objectContaining({ title: "新辅助治疗肺肠轴靶标基因分析数据", projectScoped: true }),
		]),
	);
	expect(candidates.find((item) => item.title === "全局规则")).not.toHaveProperty("projectScoped");
	expect(candidates.some((item) => item.title === "compaction 后的新观察")).toBe(false);
	expect(stats).toEqual({ durableCount: 7, observationCount: 1 });
});

it("does not provide candidates to an untrusted project", async () => {
	store = new MemoryStore(":memory:");
	store.add({
		projectId: "p1",
		sessionId: "s1",
		sourceKey: "call",
		kind: "change",
		title: "analysis.R",
		body: "",
	});
	const extension = memorySession("s1", false);
	extension.beforeStart({ messageType: "user", prompt: "analysis" });
	const waits: Promise<unknown>[] = [];
	extension.request({
		v: 1,
		query: "analysis",
		memoryQuery: "analysis",
		sessionId: "s1",
		projectTrusted: false,
		needVault: false,
		needSessionRecall: false,
		needTemporal: false,
		limit: 12,
		add: () => expect.fail("untrusted project returned candidates"),
		waitUntil: (promise: Promise<unknown>) => waits.push(promise),
	});
	await Promise.all(waits);
	expect(waits).toHaveLength(0);
});

describe("memory capture helpers", () => {
	it("captures only supported tool observations and builds safe transcripts", () => {
		expect(
			observeToolResult({
				toolCallId: "call",
				toolName: "bash",
				input: { command: "npm test" },
				content: [{ type: "text", text: "ok\ndone" }],
			}),
		).toMatchObject({ kind: "command", title: "npm test", body: "ok done" });
		expect(observeToolResult({ toolCallId: "read", toolName: "read", input: {}, content: [] })).toBeNull();
		expect(
			turnTranscript([
				{ role: "user", content: "本轮分析 key sk-abcdefghijklmnop123" },
				{ role: "assistant", stopReason: "error", content: "不记录" },
			]),
		).toBe("");
		expect(
			turnTranscript([
				{ role: "user", content: "安全摘要" },
				{ role: "assistant", content: "已完成分析" },
			]),
		).toBe("用户：安全摘要\n助手：已完成分析");
	});
});
