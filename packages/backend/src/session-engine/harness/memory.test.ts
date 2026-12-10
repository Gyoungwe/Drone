import { afterEach, describe, expect, it, vi } from "vitest";
import { MemoryStore } from "../../memory/store";
import { ContextInjections } from "../../session/context-injections";
import {
	cleanMemoryText,
	estimateTokens,
	MEMORY_PROMPT_SECTION,
	makeMemoryExtension,
	observeToolResult,
	renderMemoryBlock,
	turnTranscript,
} from "./memory";

let store: MemoryStore | undefined;
afterEach(() => {
	store?.close();
	store = undefined;
});

type Tool = {
	name: string;
	annotations?: { readOnlyHint?: boolean };
	execute: (...args: unknown[]) => Promise<{ details: Record<string, unknown> }>;
};

function session(
	id: string,
	isTrusted = true,
	summarize?: (t: string, m: unknown) => Promise<string>,
	related?: (q: string) => Promise<Array<{ path: string; title: string; text: string }>>,
	injections?: ContextInjections,
) {
	const handlers: Record<string, (event: unknown, ctx: unknown) => unknown> = {};
	const tools: Record<string, Tool> = {};
	const pi = {
		events: { on: () => () => undefined },
		on: (name: string, fn: (event: unknown, ctx: unknown) => unknown) => (handlers[name] = fn),
		registerTool: (tool: Tool) => (tools[tool.name] = tool),
	};
	(
		makeMemoryExtension({
			store: store as MemoryStore,
			projectId: "p1",
			...(summarize ? { summarize } : {}),
			...(related ? { relatedKnowledge: related } : {}),
			...(injections ? { injections } : {}),
		}) as {
			factory: (pi: never) => void;
		}
	).factory(pi as never);
	const ctx = {
		sessionManager: { getSessionId: () => id },
		isProjectTrusted: () => isTrusted,
		model: { id: "m" },
	};
	return {
		tools,
		manager: ctx.sessionManager,
		prompt: async (prompt: string, systemPrompt = "base", includeSections = true) => {
			const sections: Record<string, string> = {};
			const result = await handlers.before_agent_start?.(
				includeSections
					? { messageType: "user", prompt, systemPrompt, systemPromptOptions: { sections } }
					: { messageType: "user", prompt, systemPrompt },
				ctx,
			);
			return { result, sections };
		},
		end: (messages: unknown[]) => handlers.agent_end?.({ messages }, ctx),
		tool: (event: Record<string, unknown>) =>
			handlers.tool_result?.({ input: {}, content: [], isError: false, ...event }, ctx),
	};
}

describe("memory capture rules", () => {
	it("strips <private> and redacts secrets before storage", async () => {
		const text = cleanMemoryText("用 key sk-abcdefghijklmnop123 <private>病人姓名 张三</private> 跑", 200);
		expect(text).not.toContain("张三");
		expect(text).not.toContain("sk-abcdefghijklmnop123");
	});

	it("records changed files, commands and failures but not other tools", async () => {
		const base = { toolCallId: "c1", input: {}, content: [] };
		expect(observeToolResult({ ...base, toolName: "write", input: { path: "a.R" } })?.title).toBe("修改 a.R");
		expect(
			observeToolResult({
				...base,
				toolName: "bash",
				input: { command: "Rscript a.R" },
				content: [{ type: "text", text: "ok\ndone" }],
			}),
		).toMatchObject({ kind: "command", title: "Rscript a.R", body: "ok done" });
		expect(
			observeToolResult({
				...base,
				toolName: "read",
				isError: true,
				content: [{ type: "text", text: "ENOENT" }],
			}),
		).toMatchObject({ kind: "error", body: "ENOENT" });
		expect(observeToolResult({ ...base, toolName: "read", input: { path: "a.R" } })).toBeNull();
	});

	it("keeps the injected block within the token budget", async () => {
		const hits = Array.from({ length: 50 }, (_, i) => ({
			id: i,
			kind: "change" as const,
			title: `修改了一个很长的分析脚本文件名称第${i}号`,
			body: "",
			createdAt: 0,
		}));
		const block = renderMemoryBlock(hits);
		expect(block.count).toBeGreaterThan(0);
		expect(block.count).toBeLessThan(50);
		expect(estimateTokens(block.text)).toBeLessThanOrEqual(600);
		expect(renderMemoryBlock([])).toMatchObject({ text: "", count: 0, knowledgeCount: 0 });
	});
});

describe("memory extension", () => {
	it("captures in one session and injects into sections without overriding systemPrompt, stable across turns", async () => {
		store = new MemoryStore(":memory:");
		const first = session("s1");
		const firstTurn = await first.prompt("做差异表达分析");
		expect(firstTurn.result).toBeUndefined();
		expect(firstTurn.sections[MEMORY_PROMPT_SECTION]).toBeUndefined();
		first.tool({ toolCallId: "c1", toolName: "write", input: { path: "deseq2.R" } });

		const next = session("s2");
		const turn1 = await next.prompt("继续差异表达");
		expect(turn1.result).toBeUndefined();
		expect(turn1.sections[MEMORY_PROMPT_SECTION]).toContain("修改 deseq2.R");
		expect(turn1.sections[MEMORY_PROMPT_SECTION]?.startsWith("# 相关记忆")).toBe(true);
		expect(store.status("p1").lastLoaded).toBeGreaterThan(0);
		const turn2 = await next.prompt("下一步", "base");
		expect(turn2.result).toBeUndefined();
		expect(turn2.sections[MEMORY_PROMPT_SECTION]).toBe(turn1.sections[MEMORY_PROMPT_SECTION]);
	});

	it("records the injected block for the context breakdown (T734)", async () => {
		store = new MemoryStore(":memory:");
		session("s1").tool({ toolCallId: "c1", toolName: "write", input: { path: "deseq2.R" } });
		const injections = new ContextInjections();
		const noSections = session("s2-nosec", true, undefined, undefined, injections);
		await noSections.prompt("继续差异表达", "base", false);
		expect(injections.memoryBlock(noSections.manager)).toBeUndefined();
		const next = session("s2", true, undefined, undefined, injections);
		const turn = await next.prompt("继续差异表达");
		expect(turn.result).toBeUndefined();
		expect(injections.memoryBlock(next.manager)).toBe(turn.sections[MEMORY_PROMPT_SECTION]);
	});

	it("injects nothing and captures nothing when the project is off", async () => {
		store = new MemoryStore(":memory:");
		session("s1").tool({ toolCallId: "c1", toolName: "write", input: { path: "a.R" } });
		store.setEnabled("p1", false);
		const s2 = session("s2");
		const turn = await s2.prompt("a.R");
		expect(turn.result).toBeUndefined();
		expect(turn.sections[MEMORY_PROMPT_SECTION]).toBeUndefined();
		s2.tool({ toolCallId: "c2", toolName: "write", input: { path: "b.R" } });
		expect(store.status("p1")).toMatchObject({ count: 1, lastLoaded: 0 });
	});

	it("never breaks the session when storage fails", async () => {
		store = new MemoryStore(":memory:");
		const s = session("s1");
		store.close();
		expect(() => s.tool({ toolCallId: "c1", toolName: "write", input: { path: "a.R" } })).not.toThrow();
		const turn = await s.prompt("hi");
		expect(turn.result).toBeUndefined();
		expect(turn.sections[MEMORY_PROMPT_SECTION]).toBeUndefined();
		store = new MemoryStore(":memory:");
	});

	it("captures and injects nothing in an untrusted project", async () => {
		store = new MemoryStore(":memory:");
		session("s1").tool({ toolCallId: "c1", toolName: "write", input: { path: "a.R" } });
		const s2 = session("s2", false);
		const turn = await s2.prompt("a.R");
		expect(turn.result).toBeUndefined();
		expect(turn.sections[MEMORY_PROMPT_SECTION]).toBeUndefined();
		s2.tool({ toolCallId: "c2", toolName: "write", input: { path: "b.R" } });
		expect(store.status("p1").count).toBe(1);
	});

	it("recalls in the background only: no tools for the model, no ids in the block (T756)", async () => {
		store = new MemoryStore(":memory:");
		session("s1").tool({
			toolCallId: "c1",
			toolName: "bash",
			input: { command: "Rscript deseq2.R" },
			content: [{ type: "text", text: "Error: 样本数不足" }],
		});
		const s2 = session("s2");
		const turn = await s2.prompt("差异分析");
		expect(turn.result).toBeUndefined();
		const block = turn.sections[MEMORY_PROMPT_SECTION]!;
		expect(block).toContain("Rscript deseq2.R");
		expect(block).not.toMatch(/m:\d|\[m:|memory_get|memory_search/);
		expect(Object.keys(s2.tools)).toEqual([]);
	});

	it("injects project memory first, then related knowledge, under one shared budget", async () => {
		store = new MemoryStore(":memory:");
		session("s1").tool({ toolCallId: "c1", toolName: "write", input: { path: "deseq2.R" } });
		const many = Array.from({ length: 40 }, (_, i) => ({
			path: `Library/Papers/p${i}.md`,
			title: `差异表达方法论文第${i}篇`,
			text: "比较 DESeq2 与 edgeR 的收缩估计".repeat(3),
		}));
		const s2 = session("s2", true, undefined, async () => many);
		const turn = await s2.prompt("差异表达");
		expect(turn.result).toBeUndefined();
		const out = turn.sections[MEMORY_PROMPT_SECTION]!;
		expect(out.indexOf("修改 deseq2.R")).toBeLessThan(out.indexOf("[[Library/Papers/p0.md]]"));
		expect(estimateTokens(out)).toBeLessThanOrEqual(600);
		expect(out).not.toContain("p39.md");
		const failing = session("s3", true, undefined, async () => {
			throw new Error("kb down");
		});
		const fallback = await failing.prompt("差异表达");
		expect(fallback.result).toBeUndefined();
		expect(fallback.sections[MEMORY_PROMPT_SECTION]).toContain("修改 deseq2.R");
	});

	it("renderMemoryBlock reports memory and knowledge counts without ids", () => {
		store = new MemoryStore(":memory:");
		const r = renderMemoryBlock([{ id: 3, kind: "change", title: "修改 a.R", body: "", createdAt: 0 }], 600, [
			{ path: "Library/x.md", title: "X", text: "" },
		]);
		expect(r).toEqual({
			text: expect.stringContaining("- 1970-01-01 change：修改 a.R"),
			count: 1,
			knowledgeCount: 1,
		});
	});

	it("writes one redacted turn-end summary per session, trust-gated", async () => {
		store = new MemoryStore(":memory:");
		const seen: string[] = [];
		const summarize = async (t: string) => {
			seen.push(t);
			return "DESeq2 差异分析\n完成计数，下一步画火山图";
		};
		const msgs = [
			{ role: "user", content: "跑 DESeq2 <private>病人 张三</private> key sk-abcdefghijklmnop123" },
			{
				role: "assistant",
				content: [
					{ type: "thinking", thinking: "秘密思考" },
					{ type: "text", text: "好的" },
				],
			},
			{ role: "toolResult", content: [{ type: "text", text: "原始输出" }] },
		];
		const s1 = session("s1", true, summarize);
		s1.end(msgs);
		s1.end(msgs);
		await new Promise((r) => setTimeout(r, 0));
		expect(seen[0]).not.toContain("张三");
		expect(seen[0]).not.toContain("sk-abcdefghijklmnop123");
		expect(seen[0]).not.toContain("秘密思考");
		expect(seen[0]).not.toContain("原始输出");
		const sums = store.list("p1").filter((h) => h.kind === "summary");
		expect(sums).toHaveLength(1);
		expect(sums[0]).toMatchObject({ title: "DESeq2 差异分析" });
		session("s2", false, summarize).end(msgs);
		store.setEnabled("p1", false);
		session("s3", true, summarize).end(msgs);
		await new Promise((r) => setTimeout(r, 0));
		expect(seen).toHaveLength(2);
	});

	it("summary failure never throws and skips turns without a normal assistant reply", async () => {
		store = new MemoryStore(":memory:");
		const called: string[] = [];
		const s = session("s1", true, async (t) => {
			called.push(t);
			throw new Error("boom");
		});
		expect(() => s.end([{ role: "user", content: "hi" }])).not.toThrow();
		expect(() =>
			s.end([
				{ role: "user", content: "hi" },
				{ role: "assistant", stopReason: "error", content: [{ type: "text", text: "API 500" }] },
			]),
		).not.toThrow();
		expect(() =>
			s.end([
				{ role: "user", content: "hi" },
				{ role: "assistant", stopReason: "aborted", content: [{ type: "text", text: "中断" }] },
			]),
		).not.toThrow();
		await new Promise((r) => setTimeout(r, 0));
		expect(called).toEqual([]);
		expect(turnTranscript([{ role: "user", content: "hi" }])).toBe("");
		expect(
			turnTranscript([
				{ role: "user", content: "hi" },
				{ role: "assistant", stopReason: "error", content: "failed" },
			]),
		).toBe("");
		expect(
			turnTranscript([
				{ role: "user", content: "hi" },
				{ role: "assistant", content: "收到" },
			]),
		).toBe("用户：hi\n助手：收到");
		expect(() =>
			s.end([
				{ role: "user", content: "hi" },
				{ role: "assistant", content: "收到" },
			]),
		).not.toThrow();
		await new Promise((r) => setTimeout(r, 0));
		expect(called).toEqual(["用户：hi\n助手：收到"]);
	});

	it("injects full durable memory block alongside recalled observations in one section", async () => {
		store = new MemoryStore(":memory:");
		session("s1").tool({ toolCallId: "c1", toolName: "write", input: { path: "plot.R" } });
		const injections = new ContextInjections();
		const handlers: Record<string, (event: unknown, ctx: unknown) => unknown> = {};
		const pi = {
			events: { on: () => () => undefined },
			on: (name: string, fn: (event: unknown, ctx: unknown) => unknown) => (handlers[name] = fn),
			registerTool: () => undefined,
		};
		(
			makeMemoryExtension({
				store,
				projectId: "p1",
				injections,
				durableMemory: async (allowed) => ({
					text: `# 长期记忆（已完整加载，直接使用，无需再逐条调用工具读取）\n## 全局记忆\n- **绘图口径** [fact]：使用 Arial 字体（${allowed.join(",")}）`,
					count: 1,
				}),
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
		const out = sections[MEMORY_PROMPT_SECTION] ?? "";
		expect(out).toContain("# 长期记忆（已完整加载，直接使用，无需再逐条调用工具读取）");
		expect(out).toContain("绘图口径");
		expect(out).toContain("修改 plot.R");
		expect(injections.memoryBlock(ctx.sessionManager)).toBe(out);
		expect(store.status("p1").lastLoaded).toBe(2);
	});

	it("skips writing and does not warn when store closes before async summarize resolves (T894)", async () => {
		store = new MemoryStore(":memory:");
		const logs: string[] = [];
		const turn = [
			{ role: "user", content: "hi" },
			{ role: "assistant", content: "hello" },
		];
		const flush = () => new Promise((r) => setTimeout(r, 0));
		const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
			logs.push(String(chunk));
			return true;
		});
		try {
			let resolveSummary: ((value: string) => void) | undefined;
			const pending = new Promise<string>((resolve) => {
				resolveSummary = resolve;
			});
			session("s-dispose", true, () => pending).end(turn);
			store.close();
			expect(store.isClosed()).toBe(true);
			resolveSummary?.("会话标题\n会话摘要正文");
			await flush();
			expect(logs.some((line) => line.includes("memory summary failed"))).toBe(false);
			store = new MemoryStore(":memory:");
			session("s-fail", true, async () => {
				throw new Error("remote proxy: database is not open");
			}).end(turn);
			await flush();
			expect(logs.some((line) => line.includes("warn") && line.includes("memory summary failed"))).toBe(true);
			logs.length = 0;
			store = new MemoryStore(":memory:");
			vi.spyOn(store, "upsertSummary").mockImplementationOnce(() => {
				throw new Error("database is not open");
			});
			session("s-boundary", true, async () => "标题\n正文").end(turn);
			await flush();
			expect(logs.some((line) => line.includes("memory summary failed"))).toBe(false);
		} finally {
			writeSpy.mockRestore();
		}
	});
});
