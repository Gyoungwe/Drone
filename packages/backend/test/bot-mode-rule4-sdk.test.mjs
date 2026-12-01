import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { BRIEF, botModeHost, call, say, transcriptOf, users } from "./fixtures/bot-mode-host.mjs";

// T673 scenario 4 (rule 4: a review finding must point to evidence). The analysis bot writes a result
// table; the review bot reports an issue with two findings, one with a file-and-row pointer and one
// without any. The one without is dropped before it is stored and counted; the one with evidence is kept
// with its pointer; the bot is told which one was dropped. (The task card's count is checked in the
// renderer scenario BotsView.bot-mode-rules.scenario.test.tsx.)

const hosts = [];
afterEach(async () => {
	for (const host of hosts.splice(0)) await host.dispose();
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
});

const TABLE = "gene\tlog2_fold_change\tp_value\tadjusted_p_value\nG1\t1.2\t0.001\t\n";
const GROUNDED = "Row 2: adjusted p-value empty while the raw p-value is 0.001";
const UNGROUNDED = "The adjusted p-value column might be wrong";

function script(state) {
	const evidence = (extra = {}) => ({ kind: "file", path: state.file, label: "result table", ...extra });
	return [
		call("subagent", { agent: "analysis", task: "Run differential expression", brief: BRIEF }),
		(context) => {
			const dir = /nowhere else: (.+)\n/u.exec(users(context)[0])?.[1] ?? "";
			state.file = join(dir, "de.tsv");
			return call("write", { path: state.file, content: TABLE });
		},
		() => call("handoff_report", { verdict: "pass", summary: "done", evidence: [evidence()] }),
		say("analysis finished"),
		() =>
			call("subagent", {
				agent: "review",
				task: "Review the DE table",
				brief: BRIEF,
				review_files: [state.file],
			}),
		() =>
			call("handoff_report", {
				verdict: "issue",
				summary: "One grounded problem in the result table",
				evidence: [evidence()],
				findings: [{ summary: GROUNDED, evidence: [evidence({ row: 2 })] }, { summary: UNGROUNDED }],
			}),
		say("review finished"),
		say("main done"),
	];
}

it("drops and counts a review finding without evidence and keeps the grounded one", async () => {
	const host = await botModeHost();
	hosts.push(host);
	const state = { file: "" };
	await host.turn("Analyse and have it reviewed", script(state));
	const review = host
		.results("subagent")
		.map((m) => m.details.results[0])
		.find((r) => r.agent === "review");
	const { tools } = await transcriptOf(review.artifactPaths.jsonlPath);
	const reportResult = tools.find((tool) => tool.tool === "handoff_report");
	expect(reportResult.isError).toBe(false);
	expect(reportResult.text).toContain(`finding #2 "${UNGROUNDED}": no evidence`);

	const { handoffs } = await host.backend.bots.handoffs.list({ botId: "review", limit: 5 });
	const [record] = handoffs;
	expect(record.report).toMatchObject({ verdict: "issue", author: "bot", droppedFindings: 1 });
	expect(record.report.findings).toHaveLength(1);
	expect(record.report.findings[0].summary).toBe(GROUNDED);
	expect(record.report.findings[0].evidence[0]).toMatchObject({
		kind: "file",
		path: expect.stringMatching(/de\.tsv$/u),
		row: 2,
	});
	expect(JSON.stringify(record.report.findings)).not.toContain(UNGROUNDED);
	expect(record.signatureValid).toBe(true);
	console.info(
		`[T673 rule 4] review report: droppedFindings=${record.report.droppedFindings} dropped=${JSON.stringify(record.report.dropped)} kept=${record.report.findings.length}`,
	);
});
