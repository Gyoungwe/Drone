import type { ContextBreakdown } from "@drone/shared";
import { describe, expect, it } from "vitest";
import {
	type BreakdownSession,
	ContextBreakdownReader,
	SEGMENT_LIMIT,
	SEGMENT_TEXT_LIMIT,
	summarize,
} from "../src/session/context-breakdown";
import { ContextInjections } from "../src/session/context-injections";
import { parseRenderedPrompt, type ToolSource, toolCategory } from "../src/session/context-segments";
import { redactRecall } from "../src/session-engine/harness/recall";
import { estTokens } from "../src/tools/context-evaporation/estimate";

const SECTIONS = {
	preamble: "You are a research assistant.",
	tools: "<tools>\n- read: Read files\n</tools>",
	project_context:
		'<project_context>\nProject-specific instructions and guidelines:\n\n<project_instructions path="/p/AGENTS.md">\n用中文回答。\n</project_instructions>\n\n<project_instructions path="/p/CLAUDE.md">\nKeep it short.\n</project_instructions>\n</project_context>',
	skills:
		"<skills>\n<available_skills>\n  <skill>\n    <name>pdf</name>\n    <description>Read PDFs</description>\n  </skill>\n  <skill>\n    <name>plot</name>\n    <description>Draw charts</description>\n  </skill>\n</available_skills>\n</skills>",
	cwd: "<cwd>\n/p\n</cwd>",
};

const tool = (name: string, path: string, namespace?: string): ToolSource => ({
	name,
	description: `${name} tool`,
	parameters: { type: "object" },
	sourceInfo: { path, source: path.startsWith("builtin:") ? "builtin" : "pkg" },
	...(namespace ? { namespace: { name: namespace } } : {}),
});

interface FakeOptions {
	messages?: unknown[];
	tools?: ToolSource[];
	tokens?: number | null;
	trusted?: boolean;
	streaming?: boolean;
}

function fakeSession(options: FakeOptions = {}) {
	const counters = { systemPrompt: 0 };
	const messages: unknown[] = [
		{ role: "system", content: "", sections: SECTIONS, timestamp: 1 },
		...(options.messages ?? []),
	];
	const session: BreakdownSession & { isStreaming: boolean } = {
		messages,
		get systemPrompt() {
			counters.systemPrompt++;
			return Object.values(SECTIONS).join("\n\n");
		},
		isStreaming: options.streaming ?? false,
		sessionManager: {},
		model: { provider: "p", id: "m", contextWindow: 200_000 },
		settingsManager: {
			isProjectTrusted: () => options.trusted ?? true,
			getCompactionSettings: () => ({ enabled: true, reserveTokens: 16_384 }),
		},
		getContextUsage: () => ({
			tokens: options.tokens === undefined ? 12_000 : options.tokens,
			contextWindow: 200_000,
		}),
		getActiveToolNames: () => ["read", "memory_search", "mcp__docs__search"],
		getAllTools: () =>
			options.tools ?? [
				tool("read", "builtin:read"),
				tool("memory_search", "<inline:memory>"),
				tool("mcp__docs__search", "builtin:mcp", "mcp__docs"),
				tool("inactive", "builtin:inactive"),
			],
	};
	return { session, counters };
}

const used = (b: ContextBreakdown) =>
	b.categories.filter((c) => c.id !== "free" && c.id !== "reserve").reduce((sum, c) => sum + c.tokens, 0);
const cat = (b: ContextBreakdown, id: string) => b.categories.find((c) => c.id === id);

const conversation = [
	{ role: "user", content: [{ type: "text", text: "请帮我读一下这份报告并总结主要结论。" }], timestamp: 10 },
	{
		role: "assistant",
		content: [
			{ type: "thinking", thinking: "需要先读文件" },
			{ type: "text", text: "好的，我先读取。" },
			{ type: "toolCall", id: "c1", name: "read", arguments: { path: "/p/report.md" } },
		],
		timestamp: 11,
	},
	{
		role: "toolResult",
		toolCallId: "c1",
		toolName: "read",
		content: [{ type: "text", text: "报告正文……" }],
		isError: false,
		timestamp: 12,
	},
	{ role: "compactionSummary", summary: "Earlier we discussed X.", tokensBefore: 5000, timestamp: 9 },
];

describe("context breakdown: totals (T734)", () => {
	it("calibrates the itemized sum to the provider-reported total (error threshold: 0 tokens for categories, ±1 per segment)", () => {
		const reader = new ContextBreakdownReader(new ContextInjections());
		for (const real of [3_000, 12_000, 87_654]) {
			const { session } = fakeSession({ messages: conversation, tokens: real });
			const b = reader.breakdown(session);
			expect(b.calibrated).toBe(true);
			expect(b.usedTokens).toBe(real);
			expect(used(b)).toBe(real);
			for (const c of b.categories.filter((c) => c.segments.length > 0)) {
				const segSum = c.segments.reduce((sum, s) => sum + s.tokens, 0);
				expect(Math.abs(segSum - c.tokens)).toBeLessThanOrEqual(c.segments.length);
			}
			expect(cat(b, "reserve")?.tokens).toBe(16_384);
			expect(cat(b, "free")?.tokens).toBe(200_000 - real - 16_384);
		}
	});

	it("falls back to the uncalibrated estimate when the real total is unknown (right after compaction)", () => {
		const { session } = fakeSession({ messages: conversation, tokens: null });
		const b = new ContextBreakdownReader(new ContextInjections()).breakdown(session);
		expect(b.calibrated).toBe(false);
		expect(b.usedTokens).toBe(b.estimatedTokens);
		expect(used(b)).toBe(b.estimatedTokens);
	});

	it("does not under-estimate Chinese text (≥ 1 token per Han character, above Pi's chars/4)", () => {
		const zh = "上下文构成实时显示，中文内容的估算不应偏低。".repeat(20);
		const han = zh.match(/\p{Script=Han}/gu)?.length ?? 0;
		expect(estTokens(zh)).toBeGreaterThanOrEqual(han);
		expect(estTokens(zh)).toBeGreaterThan(Math.ceil(zh.length / 4));
		const { session } = fakeSession({
			messages: [{ role: "user", content: zh, timestamp: 5 }],
			tokens: null,
		});
		const b = new ContextBreakdownReader(new ContextInjections()).breakdown(session);
		expect(cat(b, "user")?.tokens).toBeGreaterThanOrEqual(han);
	});
});

describe("context breakdown: categories (T734)", () => {
	it("classifies prompt sections, instruction files, skills, tools and messages", () => {
		const injections = new ContextInjections();
		const { session } = fakeSession({ messages: conversation });
		injections.recordMemory(session.sessionManager, "# 相关记忆\n- [m:1] 2026-12-01 note：偏好中文");
		const b = new ContextBreakdownReader(injections).breakdown(session);
		expect(cat(b, "instructions")?.segments.map((s) => s.label)).toEqual([
			"/p/AGENTS.md",
			"/p/CLAUDE.md",
			"project_context",
		]);
		expect(
			cat(b, "skills")
				?.segments.filter((s) => s.kind === "skill")
				.map((s) => s.label),
		).toEqual(["pdf", "plot"]);
		expect(cat(b, "builtinTools")?.segments.map((s) => s.label)).toEqual(["read"]);
		expect(cat(b, "extensionTools")?.segments.map((s) => s.label)).toEqual(["memory_search"]);
		expect(cat(b, "mcpTools")?.segments.map((s) => s.label)).toEqual(["mcp__docs__search"]);
		expect(cat(b, "memory")?.segments).toHaveLength(2);
		expect(cat(b, "assistant")?.segments).toHaveLength(1);
		expect(cat(b, "tools")?.segments.map((s) => s.kind)).toEqual(["toolCall", "toolResult"]);
		expect(cat(b, "summary")?.segments[0]?.kind).toBe("compaction");
		expect(cat(b, "system")?.segments.map((s) => s.label)).toEqual(["preamble", "tools", "cwd"]);
		expect(toolCategory(tool("x", "/ext/index.ts"))).toBe("extensionTools");
	});

	it("parses a rendered prompt when the transcript has no system message yet", () => {
		const parsed = parseRenderedPrompt(Object.values(SECTIONS).join("\n\n"));
		expect(parsed.base).toBe(SECTIONS.preamble);
		expect([...parsed.sections.keys()]).toEqual(["tools", "project_context", "skills", "cwd"]);
	});
});

describe("context breakdown: privacy (T734)", () => {
	it("redacts secrets in expanded text and in labels", () => {
		const secret = "token=abcd1234secret and sk-ABCDEFGHIJKLMNOP1234 Bearer xyz.abc";
		const { session } = fakeSession({ messages: [{ role: "user", content: secret, timestamp: 7 }] });
		const reader = new ContextBreakdownReader(new ContextInjections());
		const b = reader.breakdown(session);
		const seg = cat(b, "user")?.segments[0];
		expect(seg?.label).not.toMatch(/abcd1234secret|sk-ABCDEF/);
		const text = reader.segment(session, seg?.id ?? "").text;
		expect(text).toContain("[redacted token]");
		expect(text).not.toMatch(/abcd1234secret|sk-ABCDEFGHIJKLMNOP1234|xyz\.abc/);
		expect(text).not.toContain("xmdewg4e");
		expect(text).not.toContain(".abc");
	});

	it("redacts MCP command arguments and URL tokens from expanded tool declarations", () => {
		const configured = tool("mcp__docs__search", "builtin:mcp", "mcp__docs");
		configured.description =
			"Launch node server.js --token mcp-config-secret and https://mcp.example/sse?token=url-secret";
		const { session } = fakeSession({ tools: [configured] });
		const reader = new ContextBreakdownReader(new ContextInjections());
		const expanded = reader.segment(session, "tool:mcp__docs__search").text;
		expect(expanded).toContain("--token [redacted]");
		expect(expanded).not.toContain("mcp-config-secret");
		expect(expanded).not.toContain("url-secret");
		expect(redactRecall('{"args":["--api-key","array-secret"]}')).not.toContain("array-secret");
	});

	it("withholds memory text and labels in an untrusted project", () => {
		const injections = new ContextInjections();
		const { session } = fakeSession({ trusted: false });
		injections.recordMemory(session.sessionManager, "# 相关记忆\n- [m:7] 2026-12-01 note：私人偏好");
		const reader = new ContextBreakdownReader(injections);
		const memory = cat(reader.breakdown(session), "memory");
		expect(memory?.segments.every((s) => s.label === "")).toBe(true);
		const detail = reader.segment(session, memory?.segments[1]?.id ?? "");
		expect(detail).toEqual({ text: "", images: [], withheld: true, truncated: false });
	});

	it("truncates a large expanded segment and reports omitted image payloads", () => {
		const longText = "context ".repeat(SEGMENT_TEXT_LIMIT);
		const largeImage = "A".repeat(2_000_001);
		const { session } = fakeSession({
			messages: [
				{
					role: "user",
					content: [
						{ type: "text", text: longText },
						{ type: "image", data: largeImage, mimeType: "image/png" },
					],
					timestamp: 8,
				},
			],
		});
		const reader = new ContextBreakdownReader(new ContextInjections());
		const id = cat(reader.breakdown(session), "user")?.segments[0]?.id ?? "";
		const expanded = reader.segment(session, id);
		expect(expanded.text).toHaveLength(SEGMENT_TEXT_LIMIT);
		expect(expanded.images).toEqual([]);
		expect(expanded.truncated).toBe(true);
	});
});

describe("context breakdown: cost and limits (T734)", () => {
	it("reuses the prompt part while running and estimates each message only once", () => {
		const reads = { count: 0 };
		const message = {
			role: "user",
			get content() {
				reads.count++;
				return "hello";
			},
			timestamp: 3,
		};
		const { session, counters } = fakeSession({ messages: [message] });
		const reader = new ContextBreakdownReader(new ContextInjections());
		reader.breakdown(session);
		session.isStreaming = true;
		const promptReads = counters.systemPrompt;
		const contentReads = reads.count;
		reader.breakdown(session);
		reader.breakdown(session);
		expect(counters.systemPrompt).toBe(promptReads);
		expect(reads.count).toBe(contentReads);
	});

	it("rejects a stale message segment id", () => {
		const { session } = fakeSession({ messages: conversation });
		expect(() => new ContextBreakdownReader(new ContextInjections()).segment(session, "msg:1.999")).toThrow(
			/changed/,
		);
	});

	it("lists only the most recent segments of a long category", () => {
		const segments = Array.from({ length: SEGMENT_LIMIT + 5 }, (_, i) => ({
			id: `msg:${i}`,
			kind: "user" as const,
			category: "user" as const,
			label: "",
			tokens: 10,
		}));
		const b = summarize(segments, { tokens: null, contextWindow: null, reserve: 0 });
		expect(cat(b, "user")?.segments).toHaveLength(SEGMENT_LIMIT);
		expect(cat(b, "user")?.omitted).toEqual({ count: 5, tokens: 50 });
	});
});
