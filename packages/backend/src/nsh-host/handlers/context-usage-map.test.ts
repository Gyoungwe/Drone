import type { ContextBreakdown, ContextCategoryInfo, ContextUsageInfo, SessionMessage } from "@drone/shared";
import { expect, it, vi } from "vitest";
import type { NshHostContext, SessionDetail } from "../types";
import { buildPersistedHistoryContextUsage, mapContextUsageWithBreakdown } from "./context-usage-map";
import { createSessionHandlers } from "./sessions";

const SAMPLE_CATEGORIES: ContextCategoryInfo[] = [
	{
		id: "system",
		tokens: 2_000,
		percent: 1,
		segments: [{ id: "sys-1", kind: "section", label: "System Prompt", tokens: 2_000 }],
	},
	{
		id: "instructions",
		tokens: 1_500,
		percent: 0.75,
		segments: [
			{ id: "ins-1", kind: "section", label: "Guidelines", tokens: 500 },
			{ id: "ins-2", kind: "file", label: "AGENTS.md", tokens: 1_000 },
		],
	},
	{
		id: "skills",
		tokens: 800,
		percent: 0.4,
		segments: [{ id: "sk-1", kind: "skill", label: "research", tokens: 800 }],
	},
	{
		id: "builtinTools",
		tokens: 1_200,
		percent: 0.6,
		segments: [{ id: "bt-1", kind: "tool", label: "read", tokens: 1_200 }],
		omitted: { count: 3, tokens: 0 },
	},
	{
		id: "extensionTools",
		tokens: 400,
		percent: 0.2,
		segments: [{ id: "et-1", kind: "tool", label: "ext", tokens: 400 }],
	},
	{
		id: "mcpTools",
		tokens: 300,
		percent: 0.15,
		segments: [{ id: "mt-1", kind: "tool", label: "mcp", tokens: 300 }],
	},
	{
		id: "tools",
		tokens: 500,
		percent: 0.25,
		segments: [{ id: "tr-1", kind: "toolResult", label: "screenshot", tokens: 500, images: 1 }],
	},
	{
		id: "memory",
		tokens: 900,
		percent: 0.45,
		segments: [{ id: "mem-1", kind: "memory", label: "Project notes", tokens: 900 }],
	},
	{
		id: "user",
		tokens: 1_000,
		percent: 0.5,
		segments: [
			{ id: "u-1", kind: "user", label: "Hello", tokens: 400 },
			{ id: "u-2", kind: "user", label: "Look at image", tokens: 600, images: 2 },
		],
	},
	{
		id: "assistant",
		tokens: 1_100,
		percent: 0.55,
		segments: [{ id: "a-1", kind: "assistant", label: "Reply", tokens: 1_100 }],
		omitted: { count: 2, tokens: 0 },
	},
	{
		id: "summary",
		tokens: 300,
		percent: 0.15,
		segments: [{ id: "sum-1", kind: "compaction", label: "Compacted", tokens: 300 }],
	},
	{ id: "reserve", tokens: 16_000, percent: 8, segments: [] },
	{ id: "free", tokens: 174_000, percent: 87, segments: [] },
];

function makeBreakdown(overrides?: Partial<ContextBreakdown>): ContextBreakdown {
	return {
		contextWindow: 200_000,
		usedTokens: 10_000,
		estimatedTokens: 10_000,
		calibrated: false,
		categories: SAMPLE_CATEGORIES,
		...overrides,
	};
}

function makeSessionContext(
	getContextBreakdown: ReturnType<typeof vi.fn>,
	overrides?: Partial<NonNullable<NshHostContext["backend"]["sessions"]>>,
): NshHostContext {
	const sessions = {
		listAllSessions: async () => [
			{
				sessionId: "s-active",
				cwd: "/tmp/ws",
				name: "Active",
				botId: "main",
				createdAt: 1,
				modifiedAt: 1,
				active: true,
				readOnly: false,
			},
			{
				sessionId: "s-idle",
				cwd: "/tmp/ws",
				name: "Idle",
				botId: "main",
				createdAt: 1,
				modifiedAt: 1,
				active: false,
				readOnly: false,
			},
		],
		listActiveSessionRuntime: () => [{ sessionId: "s-active", streaming: false }],
		listArchivedSessionIds: async () => [],
		getSessionMessages: async () => [],
		listPendingAsks: () => [],
		getContextUsage: vi.fn(async () => ({ tokens: null, contextWindow: 200_000, percent: null })),
		getContextBreakdown,
		...overrides,
	} as unknown as NonNullable<NshHostContext["backend"]["sessions"]>;

	return {
		backend: { sessions },
		agentDir: "/tmp/agent",
		defaultCwd: "/tmp/ws",
		workspaceRoots: new Set(["/tmp/ws"]),
		emitEvent: () => undefined,
	};
}

it("falls back to breakdown usedTokens and contextWindow on fresh session without usage", () => {
	const usage: ContextUsageInfo = { tokens: null, contextWindow: 0, percent: null };
	const breakdown = makeBreakdown({
		usedTokens: 4_500,
		contextWindow: 128_000,
		categories: [
			{
				id: "system",
				tokens: 2_500,
				percent: 1.95,
				segments: [{ id: "sys-1", kind: "section", label: "System", tokens: 2_500 }],
			},
			{
				id: "builtinTools",
				tokens: 2_000,
				percent: 1.56,
				segments: [{ id: "bt-1", kind: "tool", label: "bash", tokens: 2_000 }],
			},
		],
	});

	const result = mapContextUsageWithBreakdown(usage, breakdown);
	expect(result.usedTokens).toBe(4_500);
	expect(result.maxTokens).toBe(128_000);
	expect(result.ratio).toBeCloseTo(4_500 / 128_000);
	expect(result.breakdown?.map((s) => s.key)).toEqual(["system", "tools"]);
});

it("aggregates all 6 buckets with tools/skills split and expandable items without double-counting files", () => {
	const usage: ContextUsageInfo = { tokens: 10_000, contextWindow: 200_000, percent: 5 };
	const result = mapContextUsageWithBreakdown(usage, makeBreakdown());

	expect(result.usedTokens).toBe(10_000);
	expect(result.maxTokens).toBe(200_000);
	expect(result.ratio).toBeCloseTo(0.05);
	expect(result.breakdown).toEqual([
		{
			key: "system",
			labelZh: "系统提示与指令",
			labelEn: "System & Instructions",
			tokens: 2_500,
			ratio: 2_500 / 200_000,
			itemCount: 2,
			items: [
				{ id: "sys-1", label: "System Prompt", tokens: 2_000, kind: "section" },
				{ id: "ins-1", label: "Guidelines", tokens: 500, kind: "section" },
			],
		},
		{
			key: "tools",
			labelZh: "工具",
			labelEn: "Tools",
			tokens: 1_900,
			ratio: 1_900 / 200_000,
			itemCount: 6,
			items: [
				{ id: "bt-1", label: "read", tokens: 1_200, kind: "tool" },
				{ id: "et-1", label: "ext", tokens: 400, kind: "tool" },
				{ id: "mt-1", label: "mcp", tokens: 300, kind: "tool" },
				{ id: "tools-omitted", label: "其余 3 项", tokens: 0, kind: "omitted" },
			],
		},
		{
			key: "skills",
			labelZh: "技能",
			labelEn: "Skills",
			tokens: 800,
			ratio: 800 / 200_000,
			itemCount: 1,
			items: [{ id: "sk-1", label: "research", tokens: 800, kind: "skill" }],
		},
		{
			key: "memory",
			labelZh: "记忆与知识",
			labelEn: "Memory & Knowledge",
			tokens: 900,
			ratio: 900 / 200_000,
			itemCount: 1,
			items: [{ id: "mem-1", label: "Project notes", tokens: 900, kind: "memory" }],
		},
		{
			key: "files",
			labelZh: "工作区文件与附件",
			labelEn: "Files & Attachments",
			tokens: 2_100,
			ratio: 2_100 / 200_000,
			itemCount: 3,
			items: [
				{ id: "ins-2", label: "AGENTS.md", tokens: 1_000, kind: "file" },
				{ id: "u-2", label: "Look at image", tokens: 600, kind: "user" },
				{ id: "tr-1", label: "screenshot", tokens: 500, kind: "toolResult" },
			],
		},
		{
			key: "history",
			labelZh: "对话历史",
			labelEn: "Conversation History",
			tokens: 1_800,
			ratio: 1_800 / 200_000,
			itemCount: 5,
			items: [
				{ id: "a-1", label: "Reply", tokens: 1_100, kind: "assistant" },
				{ id: "u-1", label: "Hello", tokens: 400, kind: "user" },
				{ id: "sum-1", label: "Compacted", tokens: 300, kind: "compaction" },
				{ id: "history-omitted", label: "其余 2 项", tokens: 0, kind: "omitted" },
			],
		},
	]);
	expect(result.breakdown?.reduce((sum, seg) => sum + seg.tokens, 0)).toBe(10_000);
});

it("handles missing maxTokens by computing bucket ratios against usedTokens", () => {
	const breakdown = makeBreakdown({
		contextWindow: null,
		usedTokens: 4_000,
		categories: [
			{
				id: "system",
				tokens: 1_000,
				percent: 25,
				segments: [{ id: "sys-1", kind: "section", label: "System", tokens: 1_000 }],
			},
			{
				id: "memory",
				tokens: 3_000,
				percent: 75,
				segments: [{ id: "mem-1", kind: "memory", label: "Memory", tokens: 3_000 }],
			},
			{ id: "user", tokens: 0, percent: 0, segments: [] },
		],
	});

	const result = mapContextUsageWithBreakdown(null, breakdown);
	expect(result.usedTokens).toBe(4_000);
	expect(result.maxTokens).toBe(0);
	expect(result.ratio).toBe(0);
	expect(result.breakdown).toEqual([
		{
			key: "system",
			labelZh: "系统提示与指令",
			labelEn: "System & Instructions",
			tokens: 1_000,
			ratio: 0.25,
			itemCount: 1,
			items: [{ id: "sys-1", label: "System", tokens: 1_000, kind: "section" }],
		},
		{
			key: "memory",
			labelZh: "记忆与知识",
			labelEn: "Memory & Knowledge",
			tokens: 3_000,
			ratio: 0.75,
			itemCount: 1,
			items: [{ id: "mem-1", label: "Memory", tokens: 3_000, kind: "memory" }],
		},
	]);
});

it("returns empty snapshot without breakdown when both inputs are null", () => {
	expect(mapContextUsageWithBreakdown(null, null)).toEqual({
		usedTokens: 0,
		maxTokens: 0,
		ratio: 0,
	});
});

const ALL_BUCKETS = ["system", "tools", "skills", "memory", "files", "history"];

it("populates breakdown in sessions.get for active sessions and sessions.contextUsage", async () => {
	const getContextBreakdown = vi.fn(async () => makeBreakdown());
	const handlers = createSessionHandlers(makeSessionContext(getContextBreakdown));

	const detail = (await handlers["sessions.get"]?.("s-active")) as SessionDetail;
	expect(detail.context.usedTokens).toBe(10_000);
	expect(detail.context.breakdown?.map((s) => s.key)).toEqual(ALL_BUCKETS);

	const usage = (await handlers["sessions.contextUsage"]?.("s-active")) as SessionDetail["context"];
	expect(usage.usedTokens).toBe(10_000);
	expect(usage.breakdown).toHaveLength(6);
	expect(getContextBreakdown).toHaveBeenCalledTimes(2);

	const idleDetail = (await handlers["sessions.get"]?.("s-idle")) as SessionDetail;
	expect(idleDetail.context).toEqual({ usedTokens: 0, maxTokens: 200_000, ratio: 0 });
	expect(getContextBreakdown).toHaveBeenCalledTimes(2);
});

it("degrades gracefully when getContextBreakdown rejects", async () => {
	const getContextBreakdown = vi.fn(async () => {
		throw new Error("breakdown unavailable");
	});
	const handlers = createSessionHandlers(makeSessionContext(getContextBreakdown));

	const usage = (await handlers["sessions.contextUsage"]?.("s-active")) as SessionDetail["context"];
	expect(usage).toEqual({ usedTokens: 0, maxTokens: 200_000, ratio: 0 });
});

it("estimates persisted history context usage and upgrades to live breakdown once active", async () => {
	const messages: SessionMessage[] = [
		{
			role: "user",
			text: "总结实验记录主要结论",
			thinking: "",
			tools: [],
			images: [],
			timestamp: 1,
			entryId: "u1",
		},
		{
			role: "assistant",
			text: "处理组第 7 天显著上升。",
			thinking: "核对基线",
			tools: [{ id: "t1", name: "read", args: '{"path":"a.md"}', output: "day7=42", isError: false }],
			images: [],
			timestamp: 2,
			entryId: "a1",
			usage: { id: "r1", input: 3_200, output: 400, cacheRead: 1_200, cacheWrite: 200, cost: 0.01 },
		},
	];
	const direct = buildPersistedHistoryContextUsage(messages, 200_000);
	expect(direct).toMatchObject({ usedTokens: 5_000, maxTokens: 200_000, ratio: 5_000 / 200_000 });
	expect(direct.breakdown?.[0]?.items?.map((i) => i.id)).toEqual(expect.arrayContaining(["u1", "a1"]));
	expect(buildPersistedHistoryContextUsage(messages.slice(0, 1)).usedTokens).toBeGreaterThan(0);
	for (const bad of [undefined, 0, -100, Number.NaN])
		expect(buildPersistedHistoryContextUsage([], bad).maxTokens).toBe(200_000);
	const big = { id: "r2", input: 12_000, output: 2_000, cacheRead: 3_000_000, cacheWrite: 1_000, cost: 0.5 };
	const inflated = messages.map((m) => (m.role === "assistant" ? { ...m, usage: big } : m));
	const snap = buildPersistedHistoryContextUsage(inflated);
	expect(snap).toMatchObject({ maxTokens: 200_000, usedTokens: 15_000, ratio: 15_000 / 200_000 });

	let idleActive = false;
	const getContextBreakdown = vi.fn(async () => makeBreakdown());
	const getContextUsage = vi.fn(async (id: string) => {
		if (id !== "s-idle" || !idleActive) throw new Error(`Session not found: ${id}`);
		return { tokens: 10_000, contextWindow: 200_000, percent: 5 };
	});
	const handlers = createSessionHandlers(
		makeSessionContext(getContextBreakdown, {
			listActiveSessionRuntime: () =>
				idleActive ? [{ sessionId: "s-idle", streaming: false, compacting: false }] : [],
			peekSessionMessages: vi.fn(async (id: string) => (id === "s-idle" ? messages : null)),
			getContextUsage,
		}),
	);

	const idleDetail = (await handlers["sessions.get"]?.("s-idle")) as SessionDetail;
	expect(idleDetail.context.usedTokens).toBe(5_000);
	expect(idleDetail.context.breakdown?.map((s) => s.key)).toEqual(["history"]);
	const idleUsage = (await handlers["sessions.contextUsage"]?.("s-idle")) as SessionDetail["context"];
	expect(idleUsage.usedTokens).toBe(5_000);
	expect(idleUsage.breakdown?.map((s) => s.key)).toEqual(["history"]);
	expect(getContextUsage).not.toHaveBeenCalled();
	await expect(handlers["sessions.contextUsage"]?.("s-missing")).rejects.toThrow("Session not found");
	idleActive = true;
	const liveUsage = (await handlers["sessions.contextUsage"]?.("s-idle")) as SessionDetail["context"];
	expect(liveUsage.usedTokens).toBe(10_000);
	expect(liveUsage.breakdown?.map((s) => s.key)).toEqual(ALL_BUCKETS);
	expect(getContextBreakdown).toHaveBeenLastCalledWith("s-idle");
});
