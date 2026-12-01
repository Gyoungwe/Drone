import { afterEach, describe, expect, it } from "vitest";
import { makeHandoffReportTool } from "../src/handoffs/report-tool";
import { retrievalOutcome } from "../src/handoffs/retrieval-outcome";
import { gateHost } from "./fixtures/review-gate";

// T685: in T684 the knowledge bot's knowledge_search failed ("Plugin root path was not granted"), it reported
// pass with a self-written `check` item, and the record said pass. The host now looks at the child session's
// own tool results: when every retrieval call failed, a claimed pass is recorded as blocked.

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0)) await cleanup();
});

const result = (toolName: string, isError: boolean) => ({
	type: "message",
	message: {
		role: "toolResult",
		toolName,
		isError,
		content: [{ type: "text", text: isError ? "failed" : "ok" }],
	},
});

const SELF_CHECK = {
	verdict: "pass" as const,
	summary: "searched the knowledge base",
	evidence: [
		{
			kind: "check",
			label: "knowledge search",
			tool: "knowledge_search",
			item: "zebra",
			outcome: "searched",
		},
	],
};

async function knowledgeRun(branch: unknown[]) {
	const host = await gateHost();
	cleanups.push(host.cleanup);
	const run = await host.work(host.find("knowledge"));
	const tool = makeHandoffReportTool({ bots: host.bots });
	const ctx = {
		cwd: host.cwd,
		sessionManager: { getSessionId: () => run.sessionId, getBranch: () => branch },
	} as never;
	const output = await tool.execute("call-1", SELF_CHECK, undefined, undefined, ctx);
	return { output, record: await run.record() };
}

describe("a pass the child session's own tool results contradict", () => {
	it("records blocked, says why, when every retrieval call failed", async () => {
		const { output, record } = await knowledgeRun([
			result("knowledge_search", true),
			result("research_read_knowledge", true),
		]);
		expect(record?.report?.verdict).toBe("blocked");
		expect(record?.report?.author).toBe("bot");
		expect(record?.report?.summary).toContain("every retrieval tool call in this run failed");
		expect(record?.report?.summary).toContain("knowledge_search, research_read_knowledge");
		expect(output.details.verdict).toBe("blocked");
		expect(JSON.stringify(output.content)).toContain("Recorded as blocked, not pass");
	});

	it.each([
		["one retrieval call succeeded", [result("knowledge_search", true), result("knowledge_search", false)]],
		["no retrieval tool was used", [result("handoff_report", true), result("set_status", true)]],
	])("keeps the bot's pass when %s", async (_label, branch) => {
		const { record } = await knowledgeRun(branch);
		expect(record?.report?.verdict).toBe("pass");
		expect(record?.report?.summary).toBe(SELF_CHECK.summary);
	});
});

it("counts only tool results of retrieval tools", () => {
	expect(
		retrievalOutcome([
			result("read", false),
			result("grep", true),
			result("research_search_sources", true),
			result("deliver_files", true),
			{ type: "custom", message: { role: "toolResult", toolName: "knowledge_search", isError: true } },
		]),
	).toEqual({ attempted: 3, failed: 2, failedTools: ["grep", "research_search_sources"] });
});
