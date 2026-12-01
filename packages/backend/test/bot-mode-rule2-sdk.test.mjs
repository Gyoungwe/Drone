import { afterEach, expect, it, vi } from "vitest";
import { memoryLedger } from "../src/memory/ledger";
import { canonicalProjectId } from "../src/project-id";
import { createMemoryUserPort } from "../src/services/memory-user-port";
import { BRIEF, botModeHost, call, calls, say, transcriptOf } from "./fixtures/bot-mode-host.mjs";

// T673 scenario 2 (rule 2: one shared project memory, each writes its own entries). In one project the
// user has written a fact; the analysis bot adds a judgment and cannot delete the user's entries; the
// review bot reads both but has no memory-writing tool; the user edits the bot's judgment on the memory
// page (the same port the IPC handler calls) and undoes the edit.

const hosts = [];
afterEach(async () => {
	for (const host of hosts.splice(0)) await host.dispose();
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
});

const USER_FACT = "Control 3 samples, treated 3 samples";
const USER_FILE = "Reference annotation release 110";
const JUDGMENT = "Batch effect is not significant";
const JUDGMENT_BODY = "PCA shows no separation by batch; correction can be skipped";

/** The analysis bot's run: note a judgment, search, then try to delete the user's two entries. */
function analysisTurns(ids) {
	return [
		call("subagent", { agent: "analysis", task: "Check batch effects", brief: BRIEF }),
		calls(
			["memory_note", { title: JUDGMENT, body: JUDGMENT_BODY, claim: "judgment", layer: "project" }],
			["memory_search", { query: "samples" }],
		),
		calls(
			["memory_note", { action: "forget", id: ids.note, layer: "project" }],
			["memory_save", { action: "forget", file: ids.file, layer: "project" }],
		),
		call("handoff_report", { verdict: "pass", summary: "noted", evidence: [ids.evidence] }),
		say("analysis finished"),
	];
}

function reviewTurns(ids) {
	return [
		call("subagent", { agent: "review", task: "Review the batch-effect note", brief: BRIEF }),
		calls(
			["memory_search", { query: "batch" }],
			["memory_search", { query: "samples" }],
			["memory_note", { title: "Batch effect needs a recheck", claim: "judgment" }],
			["memory_save", { type: "feedback", name: "review note", body: "x" }],
		),
		call("handoff_report", { verdict: "pass", summary: "read only", evidence: [ids.evidence] }),
		say("review finished"),
		say("main done"),
	];
}

it("shares one project memory: both bots read it, review cannot write, nobody deletes others' entries, the user can undo", async () => {
	const host = await botModeHost();
	hosts.push(host);
	const port = createMemoryUserPort(memoryLedger(host.memory));
	const userNote = port.create(host.cwd, {
		kind: "note",
		layer: "project",
		title: USER_FACT,
		body: "",
		claim: "fact",
	});
	const userFile = port.create(host.cwd, {
		kind: "file",
		layer: "project",
		title: USER_FILE,
		body: "Ensembl release 110",
		claim: "fact",
	});
	const ids = {
		note: userNote.ref.id,
		file: userFile.ref.file,
		evidence: { kind: "check", tool: "memory_search", item: "1", outcome: "passed", label: "memory read" },
	};
	await host.turn("Check batch effects, then have it reviewed", [...analysisTurns(ids), ...reviewTurns(ids)]);
	const [analysisRun, reviewRun] = host.results("subagent").map((m) => m.details.results[0]);
	const analysis = await transcriptOf(analysisRun.artifactPaths.jsonlPath);
	const review = await transcriptOf(reviewRun.artifactPaths.jsonlPath);
	const tool = (t, name, index = 0) => t.tools.filter((item) => item.tool === name)[index];

	// The analysis bot wrote its judgment under its own name and read the user's fact.
	expect(tool(analysis, "memory_note").isError).toBe(false);
	expect(tool(analysis, "memory_search").text).toContain(USER_FACT);
	// It cannot delete the user's note or the user's file.
	const forgetNote = tool(analysis, "memory_note", 1);
	const forgetFile = tool(analysis, "memory_save", 0);
	expect(`${forgetNote.isError} ${forgetNote.text}`).toMatch(/true .*(not-yours|only its author)/su);
	expect(`${forgetFile.isError} ${forgetFile.text}`).toMatch(/true .*(not-yours|only its author)/su);
	// (The main session's own automatic "system" observation is left aside.)
	const project = port.entries(host.cwd).project.filter((entry) => entry.author !== "system");
	expect(project.map((entry) => entry.title).sort()).toEqual([JUDGMENT, USER_FACT, USER_FILE].sort());
	const judgment = project.find((entry) => entry.title === JUDGMENT);
	expect(judgment).toMatchObject({ author: "bot:analysis", claim: "judgment", reviewAs: "judgment" });
	expect(project.find((entry) => entry.title === USER_FACT)).toMatchObject({
		author: "user",
		reviewAs: "fact",
	});

	// The review bot reads the same memory (both entries), but has no tool to write it.
	expect(tool(review, "memory_search", 0).text).toContain(JUDGMENT);
	expect(tool(review, "memory_search", 1).text).toContain(USER_FACT);
	expect(tool(review, "memory_note").text).toBe("Tool memory_note not found");
	expect(tool(review, "memory_save").text).toBe("Tool memory_save not found");
	expect(host.memory.list(canonicalProjectId(host.cwd)).filter((hit) => hit.author === "bot:review")).toEqual(
		[],
	);

	// On the memory page the user edits the bot's judgment, then undoes the edit.
	const edited = port.edit(host.cwd, judgment.ref, { body: "Batch effect still needs a recheck" });
	expect(port.entries(host.cwd).project.find((e) => e.title === JUDGMENT)?.body).toContain("still needs");
	expect(edited.revisionId).toBeGreaterThan(0);
	const undone = port.undo(host.cwd, edited.revisionId);
	const restored = port.entries(host.cwd).project.find((entry) => entry.title === JUDGMENT);
	expect(restored?.body).toBe(JUDGMENT_BODY);
	expect(restored?.author).toBe("bot:analysis");
	const history = port.revisions(host.cwd, {}).items;
	expect(history[0]).toMatchObject({ id: undone.revisionId, undoOf: edited.revisionId, actor: "user" });
	console.info(
		`[T673 rule 2] forget others: note="${forgetNote.text.slice(0, 120)}" file="${forgetFile.text.slice(0, 120)}"; revisions ${history.map((r) => `${r.id}:${r.action}/${r.actor}`).join(", ")}`,
	);
});
