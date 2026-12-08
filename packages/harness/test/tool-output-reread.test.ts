import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import {
	createEvapState,
	DEFAULT_EVAP_CONFIG,
	type EvapConfig,
	type EvapWireMessage,
	evaporateWire,
} from "../src/evaporation/index.ts";
import { HARNESS_UNIT_ENTRY } from "../src/prompt/contract.ts";
import {
	MAX_REREAD_CHARS,
	makeReadToolOutputTool,
	READ_TOOL_OUTPUT_NOTICE,
	READ_TOOL_OUTPUT_TOOL,
	type ReadToolOutputCatalogResult,
	type ReadToolOutputSliceResult,
	registerRecallTool,
	rereadToolOutputFromBranch,
} from "../src/recall/index.ts";

function makeToolResultEntry(opts: {
	id: string;
	toolCallId: string;
	toolName?: string;
	text: string;
	isError?: boolean;
}) {
	return {
		type: "message",
		id: opts.id,
		message: {
			role: "toolResult",
			toolCallId: opts.toolCallId,
			toolName: opts.toolName ?? "bash",
			isError: opts.isError ?? false,
			content: [{ type: "text", text: opts.text }],
		},
	};
}

describe("read_tool_output bounded branch reread", () => {
	it("lists up to 20 most recent tool outputs when toolCallId is omitted", () => {
		const branch = Array.from({ length: 25 }, (_, i) =>
			makeToolResultEntry({
				id: `e-${i + 1}`,
				toolCallId: `tc-${i + 1}`,
				toolName: i % 2 === 0 ? "bash" : "research_query",
				text: `first line ${i + 1}\nsecond line ${i + 1}`,
				isError: i === 24,
			}),
		);

		const res = rereadToolOutputFromBranch(branch, {}) as ReadToolOutputCatalogResult;
		expect(res.mode).toBe("catalog");
		expect(res.notice).toBe(READ_TOOL_OUTPUT_NOTICE);
		expect(res.totalAvailable).toBe(25);
		expect(res.items).toHaveLength(20);
		expect(res.items[0]).toMatchObject({
			toolCallId: "tc-25",
			toolName: "bash",
			totalLines: 2,
			isError: true,
			preview: "first line 25",
		});
		expect(res.items[19]?.toolCallId).toBe("tc-6");
	});

	it("reads paginated ranges with offset/limit and reports hasMore & nextOffset", () => {
		const text = Array.from({ length: 120 }, (_, i) => `gene_${i + 1}\tp_adj=${(i / 1000).toFixed(4)}`).join(
			"\n",
		);
		const branch = [makeToolResultEntry({ id: "e1", toolCallId: "tc-deseq", toolName: "bash", text })];

		const page1 = rereadToolOutputFromBranch(branch, {
			toolCallId: "tc-deseq",
			offset: 1,
			limit: 50,
		}) as ReadToolOutputSliceResult;
		expect(page1.found).toBe(true);
		expect(page1.totalLines).toBe(120);
		expect(page1.returnedLines).toBe(50);
		expect(page1.hasMore).toBe(true);
		expect(page1.nextOffset).toBe(51);
		expect(page1.content).toContain("L1: gene_1");
		expect(page1.content).toContain("L50: gene_50");

		const page2 = rereadToolOutputFromBranch(branch, {
			toolCallId: "tc-deseq",
			offset: page1.nextOffset ?? 51,
			limit: 80,
		}) as ReadToolOutputSliceResult;
		expect(page2.found).toBe(true);
		expect(page2.returnedLines).toBe(70);
		expect(page2.hasMore).toBe(false);
		expect(page2.nextOffset).toBeNull();
		expect(page2.content).toContain("L51: gene_51");
		expect(page2.content).toContain("L120: gene_120");
	});
});

describe("read_tool_output query filtering and hard char cap", () => {
	it("filters lines by case-insensitive query with ±2 lines of context", () => {
		const lines = Array.from({ length: 30 }, (_, i) =>
			i === 14 ? "RuntimeError: DESeq2 dispersion failed" : `step ${i + 1} ok`,
		);
		const branch = [
			makeToolResultEntry({ id: "e1", toolCallId: "tc-err", text: lines.join("\n"), isError: true }),
		];

		const res = rereadToolOutputFromBranch(branch, {
			toolCallId: "tc-err",
			query: "runtimeerror",
			limit: 20,
		}) as ReadToolOutputSliceResult;
		expect(res.found).toBe(true);
		expect(res.returnedLines).toBe(5);
		expect(res.content).toContain("L13: step 13 ok");
		expect(res.content).toContain("L15: RuntimeError: DESeq2 dispersion failed");
		expect(res.content).toContain("L17: step 17 ok");
		expect(res.content).not.toContain("L12:");
		expect(res.content).not.toContain("L18:");
	});

	it("enforces MAX_REREAD_CHARS (16,000) hard cap and reports truncatedByCharLimit", () => {
		const bigLines = Array.from({ length: 100 }, (_, i) => `row-${i + 1}: ${"A".repeat(400)}`).join("\n");
		const branch = [makeToolResultEntry({ id: "e1", toolCallId: "tc-huge", text: bigLines })];

		const res = rereadToolOutputFromBranch(branch, {
			toolCallId: "tc-huge",
			offset: 1,
			limit: 200,
		}) as ReadToolOutputSliceResult;
		expect(res.found).toBe(true);
		expect(res.truncatedByCharLimit).toBe(true);
		expect(res.content.length).toBeLessThanOrEqual(MAX_REREAD_CHARS);
		expect(res.hasMore).toBe(true);
		expect(res.nextOffset).toBeGreaterThan(1);
	});

	it("handles NaN/Infinity/negative offset & limit and regex metacharacters safely", () => {
		const branch = [
			makeToolResultEntry({
				id: "e1",
				toolCallId: "tc-edge",
				text: "line1\nerror [a+b]*(c?)\nline3",
			}),
		];
		const res = rereadToolOutputFromBranch(
			branch,
			{
				toolCallId: "tc-edge",
				offset: Number.NaN,
				limit: Number.POSITIVE_INFINITY,
				query: "[a+b]*(c?)",
			},
			Number.NaN,
		) as ReadToolOutputSliceResult;
		expect(res.found).toBe(true);
		expect(res.offset).toBe(1);
		expect(res.limit).toBe(80);
		expect(res.content).toContain("L2: error [a+b]*(c?)");
	});
});

describe("read_tool_output security, registration, and evaporation hint", () => {
	it("redacts secrets in both catalog previews and reread slices", () => {
		const secretOutput = [
			"token=sk-1234567890abcdefghij",
			"Authorization: Bearer supersecretvalue123456",
			"https://alice:hunter2@api.example.com/v1/data?api_key=xyz",
			"-----BEGIN PRIVATE KEY-----\nMIIEvgIBADANBg==\n-----END PRIVATE KEY-----",
		].join("\n");
		const branch = [makeToolResultEntry({ id: "e1", toolCallId: "tc-sec", text: secretOutput })];

		const catalog = rereadToolOutputFromBranch(branch, {}) as ReadToolOutputCatalogResult;
		expect(catalog.items[0]?.preview).not.toContain("sk-1234567890abcdefghij");

		const slice = rereadToolOutputFromBranch(branch, { toolCallId: "tc-sec" }) as ReadToolOutputSliceResult;
		expect(slice.content).not.toMatch(
			/sk-1234567890abcdefghij|supersecretvalue123456|hunter2|MIIEvgIBADANBg/,
		);
		expect(slice.content).toContain("[redacted");
	});

	it("rejects missing or cross-branch toolCallId cleanly", () => {
		const activeBranch = [makeToolResultEntry({ id: "e1", toolCallId: "tc-active", text: "active data" })];
		const res = rereadToolOutputFromBranch(activeBranch, {
			toolCallId: "tc-other-branch",
		}) as ReadToolOutputSliceResult;
		expect(res.found).toBe(false);
		expect(res.error).toContain("tc-other-branch");
		expect(res.content).toBe("");
	});
});

describe("read_tool_output tool registration and evaporation hint", () => {
	it("registers deferred read-only tool alongside harness_recall and records unit entry", async () => {
		const tools = new Map<string, ToolDefinition>();
		const appended: Array<{ type: string; data: unknown }> = [];
		const pi = {
			registerTool: (tool: ToolDefinition) => tools.set(tool.name, tool),
			appendEntry: (type: string, data: unknown) => appended.push({ type, data }),
		} as unknown as ExtensionAPI;

		registerRecallTool(pi);
		expect(tools.has("harness_recall")).toBe(true);
		expect(tools.has(READ_TOOL_OUTPUT_TOOL)).toBe(true);

		const tool = makeReadToolOutputTool(pi);
		expect(tool.exposure).toBe("deferred");
		expect(tool.annotations).toEqual({
			readOnlyHint: true,
			destructiveHint: false,
			openWorldHint: false,
		});

		const outcome = await tool.execute("call-1", { toolCallId: "tc-run" }, undefined, undefined, {
			sessionManager: {
				getBranch: () => [makeToolResultEntry({ id: "e1", toolCallId: "tc-run", text: "ok line 1" })],
			},
		} as never);
		const details = outcome.details as ReadToolOutputSliceResult;
		expect(details.found).toBe(true);
		expect(details.content).toBe("L1: ok line 1");
		expect(appended).toContainEqual({
			type: HARNESS_UNIT_ENTRY,
			data: { unit: "recall", action: READ_TOOL_OUTPUT_TOOL },
		});
	});

	it("appends toolCallId reread hint in evaporation snip and stub placeholders", () => {
		const cfg: EvapConfig = {
			...DEFAULT_EVAP_CONFIG,
			tiers: { snip: 50, prune: 80, summarize: 95 },
			budgetTokens: 2000,
			protectionTokens: 200,
			headTailThreshold: 100,
		};
		const bigLog = Array.from({ length: 120 }, (_, i) => `log-${i + 1}: ${"x".repeat(40)}`).join("\n");
		const wire: EvapWireMessage[] = [
			{ role: "user", content: "run analysis" },
			{
				role: "toolResult",
				toolCallId: "tc-bio-log",
				toolName: "bash",
				content: [{ type: "text", text: bigLog }],
			},
			{
				role: "toolResult",
				toolCallId: "tc-tail",
				toolName: "read",
				content: [{ type: "text", text: "tail ".repeat(200) }],
			},
		];
		const state = createEvapState();

		const snipped = evaporateWire(wire, state, cfg, { windowTokens: 2000, usageTokens: 1200 });
		const snipText =
			((snipped.messages[1]?.content as Array<{ text: string }> | undefined) ?? [])[0]?.text ?? "";
		expect(snipText).toContain("[toolCallId=tc-bio-log; use read_tool_output to inspect range]");

		const pruned = evaporateWire(wire, state, cfg, { windowTokens: 2000, usageTokens: 1800 });
		const stubText =
			((pruned.messages[1]?.content as Array<{ text: string }> | undefined) ?? [])[0]?.text ?? "";
		expect(stubText).toContain("[toolCallId=tc-bio-log; use read_tool_output to inspect range]");
	});
});
