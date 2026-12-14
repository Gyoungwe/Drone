import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, it } from "vitest";
import {
	CODEMODE_TEXT_LIMIT,
	governCodemodeResult,
	registerGuardExtension,
	summarizeCodemodeCalls,
} from "./index.ts";

const tempDirs: string[] = [];
afterEach(() => {
	while (tempDirs.length) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

it("surfaces nested ok/failed/cancelled counts even when outer result isError=false", () => {
	const calls = [
		...Array.from({ length: 20 }, (_, i) => ({ tool: `mcp__tu__exec_${i}`, status: "ok" })),
		...Array.from({ length: 6 }, (_, i) => ({
			tool: `mcp__chembl__q_${i}`,
			status: "error",
			error: `Request timeout on batch ${i}`,
		})),
		{ tool: "mcp__pubchem__lookup", status: "cancelled" },
	];
	const summary = summarizeCodemodeCalls({ calls });
	expect(summary).toMatchObject({ total: 27, ok: 20, failed: 6, cancelled: 1 });
	expect(summary?.failures).toHaveLength(6);

	const governed = governCodemodeResult({
		toolName: "codemode",
		isError: false,
		content: [{ type: "text", text: "Batch finished with partial output." }],
		details: { calls },
	});
	expect(governed.modified).toBe(true);
	expect(governed.truncated).toBe(false);
	const text = (governed.content?.[0] as { text?: string } | undefined)?.text ?? "";
	expect(text).toContain("嵌套调用: 20 成功 / 6 失败 / 1 取消");
	expect(text).toContain("mcp__chembl__q_0");
	expect(
		(governed.details as { codemodeSummary?: { partialFailure?: boolean } }).codemodeSummary?.partialFailure,
	).toBe(true);
});

it("compresses >8K exploratory codemode output while preserving errors, fullOutputPath, and offset guide", () => {
	const spillDir = mkdtempSync(join(tmpdir(), "drone-cm-test-"));
	tempDirs.push(spillDir);
	const longLines = [
		"HEADER_LINE_START: exploring ToolUniverse endpoints",
		...Array.from({ length: 250 }, (_, i) => `row-${i}: ${"x".repeat(45)}`),
		"TypeError: tools.tool_search is not a function at line 42",
		"Error: chembl query timed out after 45000ms",
		"TAIL_LINE_END: summary footer",
	];
	const fullText = longLines.join("\n");
	expect(fullText.length).toBeGreaterThan(CODEMODE_TEXT_LIMIT);

	const governed = governCodemodeResult(
		{
			toolName: "codemode",
			isError: false,
			content: [{ type: "text", text: fullText }],
			details: {
				calls: [
					{ tool: "mcp__tu__grep", status: "ok" },
					{ tool: "mcp__chembl__get", status: "error", error: "45s timeout" },
				],
			},
		},
		{ spillDir, sessionId: "sess-1" },
	);
	expect(governed.modified).toBe(true);
	expect(governed.truncated).toBe(true);
	expect(governed.fullOutputPath).toBeDefined();
	const fullPath = governed.fullOutputPath ?? "";
	expect(existsSync(fullPath)).toBe(true);
	expect(readFileSync(fullPath, "utf8")).toBe(fullText);

	const summaryText = (governed.content?.[0] as { text?: string } | undefined)?.text ?? "";
	expect(summaryText.length).toBeLessThanOrEqual(CODEMODE_TEXT_LIMIT);
	expect(summaryText).toContain("嵌套调用: 1 成功 / 1 失败");
	expect(summaryText).toContain("TypeError: tools.tool_search is not a function");
	expect(summaryText).toContain("HEADER_LINE_START");
	expect(summaryText).toContain("TAIL_LINE_END");
	expect(summaryText).toContain("offset:");
});

it("integrates with registerGuardExtension tool_result hook", () => {
	const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
	const pi = {
		on: (event: string, fn: (event: unknown, ctx: unknown) => unknown) => {
			handlers.set(event, fn);
			return () => undefined;
		},
		appendEntry: () => undefined,
	} as unknown as ExtensionAPI;
	registerGuardExtension(pi);
	const ctx = { sessionManager: { getSessionId: () => "s-cm", getBranch: () => [] } };
	handlers.get("session_start")?.({}, ctx);

	const result = handlers.get("tool_result")?.(
		{
			toolName: "codemode",
			input: { code: "run()" },
			isError: false,
			content: [{ type: "text", text: "done" }],
			details: {
				calls: [
					{ tool: "mcp__string__ppi", status: "ok" },
					{ tool: "mcp__chembl__act", status: "error", error: "502" },
				],
			},
		},
		ctx,
	) as { content?: Array<{ text: string }> } | undefined;
	expect(result?.content?.[0]?.text).toContain("嵌套调用: 1 成功 / 1 失败");
});
