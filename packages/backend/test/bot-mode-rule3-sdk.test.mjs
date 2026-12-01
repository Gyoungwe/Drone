import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { AgentSession } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, it, vi } from "vitest";
import { HANDOFF_REMINDER } from "../src/handoffs/child";
import { BRIEF, botModeHost, call, say, text, transcriptOf } from "./fixtures/bot-mode-host.mjs";

// T673 scenario 3 (rule 3: fixed brief, three-state report). The main session hands the analysis bot a
// five-field brief four times. The child answers "pass", "issue" and "blocked" once each; the fourth stops
// without a report, is reminded exactly once, and the host records "blocked". A brief missing a field is
// refused before any model starts. Every handoff record's signature checks out.

const hosts = [];
afterEach(async () => {
	for (const host of hosts.splice(0)) await host.dispose();
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
});

const EVIDENCE = [{ kind: "file", path: "samples.tsv", row: 2, label: "sample sheet row 2" }];
const dispatch = (task, brief = BRIEF) => call("subagent", { agent: "analysis", task, brief });
const report = (args) => call("handoff_report", { evidence: EVIDENCE, ...args });

function script() {
	return [
		dispatch("incomplete brief", { ...BRIEF, verification: "" }),
		dispatch("run 1: pass"),
		report({ verdict: "pass", summary: "412 up, 380 down; direction treated vs control" }),
		say("analysis finished"),
		dispatch("run 2: issue"),
		report({
			verdict: "issue",
			summary: "Two sample names do not match the matrix columns",
			findings: [{ summary: "S7 and S8 are not matrix columns", evidence: EVIDENCE }],
		}),
		say("analysis finished"),
		dispatch("run 3: blocked"),
		report({
			verdict: "blocked",
			summary: "The compute host is unreachable",
			questions: [{ id: "q1", question: "Use the local machine instead of the cluster?" }],
		}),
		say("analysis finished"),
		dispatch("run 4: no report"),
		say("DE done, forgot to report"),
		say("Still nothing to report."),
		say("main done"),
	];
}

it("records a signed five-field handoff for each run with pass, issue, blocked, and the host's blocked", async () => {
	const host = await botModeHost();
	hosts.push(host);
	await writeFile(join(host.cwd, "samples.tsv"), "id\tgroup\nS1\tctl\n");
	const reminders = vi.spyOn(AgentSession.prototype, "sendUserMessage");
	await host.turn("Hand the DE work over four times", script());
	const results = host.results("subagent");
	expect(results).toHaveLength(5);
	// A brief with an empty field is refused before any model starts.
	expect(results[0].isError).toBe(true);
	expect(text(results[0])).toMatch(/brief/u);
	expect((await host.backend.bots.index().list("analysis")).total).toBe(4);

	const { handoffs } = await host.backend.bots.handoffs.list({
		parentSessionId: host.session.sessionId,
		limit: 10,
	});
	const records = handoffs.reverse();
	expect(records.map((record) => [record.report?.verdict, record.report?.author])).toEqual([
		["pass", "bot"],
		["issue", "bot"],
		["blocked", "bot"],
		["blocked", "host"],
	]);
	for (const record of records) {
		expect(record.brief).toEqual(BRIEF);
		expect(record).toMatchObject({ fromBotId: "main", toBotId: "analysis", signatureValid: true });
	}
	expect(records[1].report.findings[0]).toMatchObject({ summary: "S7 and S8 are not matrix columns" });
	expect(records[2].report.questions[0]).toMatchObject({
		question: "Use the local machine instead of the cluster?",
	});
	expect(records[3].report).toMatchObject({ hostReason: "no-report" });
	expect(records[3].reminded).toBe(true);
	expect(records.slice(0, 3).every((record) => record.reminded === false)).toBe(true);

	// The brief's five fields reach the child's first message; the silent run is reminded exactly once.
	const first = await transcriptOf(results[1].details.results[0].artifactPaths.jsonlPath);
	for (const value of Object.values(BRIEF)) expect(first.users[0]).toContain(value);
	const silent = await transcriptOf(results[4].details.results[0].artifactPaths.jsonlPath);
	expect(silent.users).toEqual([expect.any(String), HANDOFF_REMINDER]);
	expect(reminders).toHaveBeenCalledTimes(1);
	console.info(
		`[T673 rule 3] refused brief: ${text(results[0]).slice(0, 160)}; verdicts ${records.map((r) => `${r.report.verdict}/${r.report.author}/sig=${r.signatureValid}`).join(", ")}`,
	);
});
