import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { getCurrentSystemPrompt } from "@earendil-works/pi-ai/utils/transcript";
import { afterEach, expect, it, vi } from "vitest";
import { BRIEF, botModeHost, call, calls, say, transcriptOf, users } from "./fixtures/bot-mode-host.mjs";

// T673 scenario 1 (rule 1: identity and memory persist, sessions are one-off). The same analysis bot is
// dispatched on "Monday" and on "Thursday" from the main session. Thursday's child session starts with
// only its own brief (no trace of Monday's conversation) but sees the memory it saved on Monday.

const hosts = [];
afterEach(async () => {
	for (const host of hosts.splice(0)) await host.dispose();
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
});

const MONDAY_TASK = "Monday: differential expression for the scATAC batch-correction cohort";
const THURSDAY_TASK = "Thursday: compare long-read assembly tools on the registered reads";
const PREFERENCE = "The user prefers DESeq2 for bulk RNA-seq";
const MONDAY_REPLY = "MONDAY-ONLY: read 40 abstracts on batch correction";

it("starts Thursday's run without Monday's conversation but with Monday's own memory", async () => {
	const host = await botModeHost();
	hosts.push(host);
	await writeFile(join(host.cwd, "samples.tsv"), "id\tgroup\nS1\tctl\n");
	const evidence = [{ kind: "file", path: "samples.tsv", row: 2, label: "sample sheet row 2" }];
	const seen = {};
	await host.turn("Run Monday's analysis", [
		call("subagent", { agent: "analysis", task: MONDAY_TASK, brief: BRIEF }),
		(context) => {
			seen.monday = users(context);
			return calls([
				"memory_save",
				{ type: "feedback", name: PREFERENCE, body: "Use DESeq2 with apeglm shrinkage", layer: "project" },
			]);
		},
		say(MONDAY_REPLY),
		call("handoff_report", { verdict: "pass", summary: "Monday done", evidence }),
		say("analysis finished"),
		say("main: Monday done"),
	]);
	await host.turn("Run Thursday's analysis", [
		call("subagent", { agent: "analysis", task: THURSDAY_TASK, brief: BRIEF }),
		(context) => {
			seen.thursday = users(context);
			seen.thursdaySystem = getCurrentSystemPrompt(context.messages);
			return call("handoff_report", { verdict: "pass", summary: "Thursday done", evidence });
		},
		say("analysis finished"),
		say("main: Thursday done"),
	]);

	// Two runs of the same bot, two different child sessions.
	const runs = (await host.backend.bots.index().list("analysis")).runs;
	expect(runs).toHaveLength(2);
	expect(new Set(runs.map((run) => run.childSessionId)).size).toBe(2);
	// Thursday's child saw exactly one user message: its own brief, nothing from Monday.
	expect(seen.thursday).toHaveLength(1);
	expect(seen.thursday[0]).toContain(THURSDAY_TASK);
	for (const monday of [MONDAY_TASK, MONDAY_REPLY]) expect(seen.thursday[0]).not.toContain(monday);
	expect(seen.thursdaySystem).not.toContain(MONDAY_REPLY);
	// ...but Monday's saved memory is in its project memory index.
	expect(seen.thursdaySystem).toContain("项目记忆索引");
	expect(seen.thursdaySystem).toContain(PREFERENCE);
	console.info(`[T673 rule 1] Thursday first message (${seen.thursday[0].length} chars)`);
});
