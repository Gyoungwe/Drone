import { afterEach, expect, it, vi } from "vitest";
import { USER_AUTHOR } from "../src/memory/author";
import { memoryLedger } from "../src/memory/ledger";
import { canonicalProjectId } from "../src/project-id";
import { createMemoryUserPort } from "../src/services/memory-user-port";
import { BRIEF, botModeHost, call, calls, say, transcriptOf } from "./fixtures/bot-mode-host.mjs";

// T673 scenario 2 (rule 2: one shared project memory, each writes its own entries). In one project the
// user has written a fact and a file; the analysis bot saves a judgment and cannot delete the user's
// file; the review bot has no memory-writing tool; the user edits their fact on the memory page (the
// same port the IPC handler calls) and undoes the edit. Observation memory has no model tools (T756).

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

/** The analysis bot's run: save a judgment, then try to delete the user's file. */
function analysisTurns(ids) {
	return [
		call("subagent", { agent: "analysis", task: "Check batch effects", brief: BRIEF }),
		calls([
			"memory_save",
			{ type: "feedback", name: JUDGMENT, body: JUDGMENT_BODY, claim: "judgment", layer: "project" },
		]),
		calls(["memory_save", { action: "forget", file: ids.file, layer: "project" }]),
		call("handoff_report", { verdict: "pass", summary: "noted", evidence: [ids.evidence] }),
		say("analysis finished"),
	];
}

function reviewTurns(ids) {
	return [
		call("subagent", { agent: "review", task: "Review the batch-effect note", brief: BRIEF }),
		calls(
			["memory_search", { query: "batch" }],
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
	const ledger = memoryLedger(host.memory);
	// The memory page's file entries live in pi-core's library; this scenario only touches observations
	// through the port, so the pi-core source is never reached.
	const port = createMemoryUserPort(ledger, {
		lib: () => Promise.reject(new Error("pi-core not under test")),
	});
	const userNote = await port.create(host.cwd, {
		kind: "note",
		layer: "project",
		title: USER_FACT,
		body: "",
		claim: "fact",
	});
	// A user-authored file in the host ledger the memory_save tool shares with bots.
	const userFile = ledger.saveFile(USER_AUTHOR, "project", host.cwd, {
		name: USER_FILE,
		description: USER_FILE,
		type: "project",
		body: "Ensembl release 110",
		claim: "fact",
	});
	const ids = {
		file: userFile.file,
		evidence: { kind: "check", tool: "read", item: "1", outcome: "passed", label: "memory read" },
	};
	await host.turn("Check batch effects, then have it reviewed", [...analysisTurns(ids), ...reviewTurns(ids)]);
	const [analysisRun, reviewRun] = host.results("subagent").map((m) => m.details.results[0]);
	const analysis = await transcriptOf(analysisRun.artifactPaths.jsonlPath);
	const review = await transcriptOf(reviewRun.artifactPaths.jsonlPath);
	const tool = (t, name, index = 0) => t.tools.filter((item) => item.tool === name)[index];

	// The analysis bot saved its judgment under its own name and cannot delete the user's file.
	expect(tool(analysis, "memory_save", 0).isError).toBe(false);
	const forgetFile = tool(analysis, "memory_save", 1);
	expect(`${forgetFile.isError} ${forgetFile.text}`).toMatch(/true .*(not-yours|only its author)/su);
	const entries = async () => ledger.entries("project", host.cwd);
	const files = (await entries()).files;
	expect(files.map((file) => file.name).sort()).toEqual([JUDGMENT, USER_FILE].sort());
	expect(files.find((file) => file.name === JUDGMENT)).toMatchObject({ author: "bot:analysis" });

	// The review bot has no memory tool at all, and observation memory none for anyone.
	expect(tool(review, "memory_search").text).toBe("Tool memory_search not found");
	expect(tool(review, "memory_save").text).toBe("Tool memory_save not found");
	expect(host.memory.list(canonicalProjectId(host.cwd)).filter((hit) => hit.author === "bot:review")).toEqual(
		[],
	);

	// On the memory page the user edits their fact, then undoes the edit.
	const ref = { layer: "project", kind: "observation", id: userNote.ref.id };
	const edited = await port.edit(host.cwd, ref, { body: "Control 3, treated 3, S5 excluded" });
	const factNow = async () => (await entries()).observations.find((e) => e.title === USER_FACT);
	expect((await factNow())?.body).toContain("S5 excluded");
	expect(edited.revisionId).toBeGreaterThan(0);
	const undone = await port.undo(host.cwd, { kind: "observation", revisionId: edited.revisionId });
	expect((await factNow())?.body).toBe("");
	expect(undone.revisionId).toBeGreaterThan(edited.revisionId);
});
