import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { getCurrentTools } from "@earendil-works/pi-ai/utils/transcript";
import { Type } from "typebox";
import { afterEach, expect, it, vi } from "vitest";
import { HANDOFFS_DIR } from "../src/handoffs/store";
import { BRIEF, botModeHost, call, say, text, users } from "./fixtures/bot-mode-host.mjs";
import { KNOWLEDGE_CHILD_TOOLS, RESEARCH_CHILD_TOOLS } from "./fixtures/read-only-plugins.mjs";

// T676 acceptance 1, 2, 4 and 7 on the real SDK through the production wiring (SessionService, the
// subagent tool, the plugin worker process). The literature and knowledge bots are dispatchable; their
// child sessions get exactly the tools their definitions list (the read tools come from a stand-in for
// the T675 read-only plugin entries) and no write tool. What they want kept comes back as candidates in
// the signed handoff; the main session lists them, the host asks the user explicitly for each adoption
// (even in full access) and records only what the user confirms. T678: the host itself writes the
// research note at its own path and sends the Zotero item's declared fields through the main session's
// research_zotero_save (a local stand-in captures them); only the Wiki change is submitted by the main
// session, as a pending proposal. A candidate changed on disk is refused and nothing is recorded or written.

const hosts = [];
afterEach(async () => {
	for (const host of hosts.splice(0).reverse()) await host.dispose();
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
});

const RECEIPT = { kind: "receipt", id: "rcpt-1", label: "reading receipt rcpt-1" };
const NOTE = {
	kind: "research-note",
	title: "Batch correction in scATAC",
	body: "Harmony and scVI compared on three datasets; Harmony kept rare cell types.",
	sources: [RECEIPT],
};
const ZOTERO_FIELDS = {
	title: "Batch correction benchmarks",
	doi: "10.1234/batch.2024",
	creators: [{ last_name: "Smith", first_name: "Jane" }],
	date: "2024",
	tags: ["atac"],
};
const ZOTERO = {
	kind: "zotero-item",
	title: "Smith 2024",
	body: "Benchmarks four methods; keep it for the review.",
	zotero: ZOTERO_FIELDS,
	sources: [RECEIPT],
};
const WIKI = {
	kind: "wiki-update",
	title: "Add Harmony caveat",
	target: "wiki/batch-correction.md",
	body: "Harmony corrects on PCA embeddings; it does not change counts.",
	sources: [{ kind: "contract", ref_kind: "knowledge-entry", ref_id: "kb-7", label: "knowledge entry kb-7" }],
};
/** Tools that write or send anything; none may reach a literature or knowledge child session. */
const WRITE_TOOLS = [
	"write",
	"edit",
	"bash",
	"research_deposit_research_note",
	"research_loop",
	"research_zotero_save",
	"research_zotero_update",
	"research_maintain_knowledge",
	"research_propose_wiki_update",
	"research_delegate_knowledge",
	"knowledge_submit",
];
const ALWAYS = ["contact_supervisor", "handoff_report"];
// set_status, webfetch and memory_save belong to pi-core / pi-research read-only entries (T756/T764/T770);
// the minimal stand-in extensions here do not register them.
const MEMORY = [];

/**
 * Main-session stand-ins for the plugin write tools: a pending Wiki proposal file under the project, an
 * in-memory Zotero library (nothing leaves the machine). `where.cwd` is set once the host exists.
 */
function writeTools(where, zotero) {
	const params = Type.Object({}, { additionalProperties: true });
	const ok = (text) => ({ content: [{ type: "text", text }], details: {} });
	return [
		{
			name: "research_propose_wiki_update",
			label: "Propose Wiki update",
			description: "Submit a Wiki change as a pending proposal",
			parameters: params,
			execute: async (_id, input) => {
				await mkdir(join(where.cwd, "wiki-proposals"), { recursive: true });
				await writeFile(join(where.cwd, "wiki-proposals", "pending-1.json"), JSON.stringify(input));
				return ok("Proposal pending-1 is waiting for review.");
			},
		},
		{
			name: "research_zotero_save",
			label: "Save to Zotero",
			description: "Save an item to Zotero",
			parameters: params,
			execute: async (_id, input) => {
				zotero.push(input);
				return { ...ok("saved"), details: { status: "saved", zoteroKey: "ABCD2345" } };
			},
		},
	];
}

/** Answers the host's explicit candidate confirmations by candidate number; everything else denied. */
const answerByCandidate = (answers) => (request) => {
	const number = /candidate #(\d+)/u.exec(request.title)?.[1];
	return number && answers[number] === "allow" ? "allow" : "deny";
};

const toolNames = (context) => getCurrentTools(context.messages || []).map((tool) => tool.name);
const lastResult = (context) => text(context.messages.filter((m) => m.role === "toolResult").at(-1));
const runIdIn = (output) => /Candidates in handoff (\S+) /u.exec(output)?.[1] ?? "";

/** The main session delegates a close reading, then lists and adopts #1 (the host writes it) and #2 (the host sends it). */
function literatureScript(s) {
	return [
		call("subagent", {
			agent: "literature",
			task: "Read research-sources/paper.pdf closely",
			brief: BRIEF,
			playbook: "literature-close-reading",
		}),
		(context) => {
			s.childTools = toolNames(context);
			s.first = users(context)[0];
			return call("research_read_source", { path: "research-sources/paper.pdf" });
		},
		(context) => {
			s.read = lastResult(context);
			return call("handoff_report", {
				verdict: "pass",
				summary: "Steps 1-7 done; pages 1-5 read.",
				evidence: [RECEIPT],
				candidates: [NOTE, ZOTERO],
			});
		},
		say("literature finished"),
		(context) => {
			s.subagent = lastResult(context);
			s.runId = runIdIn(s.subagent);
			return call("handoff_candidates", { run_id: s.runId });
		},
		(context) => {
			s.listing = lastResult(context);
			return call("handoff_candidates", { run_id: s.runId, index: 1, decision: "adopt" });
		},
		(context) => {
			s.adopted = lastResult(context);
			return call("handoff_candidates", { run_id: s.runId, index: 2, decision: "adopt" });
		},
		(context) => {
			s.sent = lastResult(context);
			return say("main done");
		},
	];
}

it("literature: read-only child, candidates come back signed, the host writes the note and sends the Zotero fields", async () => {
	const [zotero, where] = [[], {}];
	const h = await botModeHost({
		readOnlyPlugins: true,
		customTools: writeTools(where, zotero),
		answer: answerByCandidate({ 1: "allow", 2: "allow" }),
	});
	hosts.push(h);
	where.cwd = h.cwd;
	const s = {};
	await h.turn("Read the scATAC batch paper closely and keep what matters", literatureScript(s));

	// Acceptance 1: exactly the definition's available tools (plugin reads + host tools), and no write tool.
	const definition = ["read", "grep", "find", "ls", ...RESEARCH_CHILD_TOOLS];
	expect(new Set(s.childTools)).toEqual(new Set([...definition, ...ALWAYS, ...MEMORY]));
	for (const name of WRITE_TOOLS) expect(s.childTools).not.toContain(name);
	expect(s.first).toContain("## Playbook: literature-close-reading");
	expect(s.read).toContain("Receipt rcpt-1");

	// Candidates in the signed handoff → listed → adopted after an explicit ask (full access) → written by the host.
	expect(h.backend.sessionPermissions.getMode(h.session.sessionId)).toBe("fullAccess");
	expect(s.subagent).toContain("nothing has been written");
	expect(s.listing).toContain("#1 [research-note] Batch correction in scATAC");
	expect(s.listing).toContain("Status: pending");
	expect(s.adopted).toContain("Drone wrote it to research-notes/batch-correction-in-scatac.md");
	expect(s.sent).toContain("Drone sent its declared fields to Zotero (status saved, item ABCD2345)");
	const asked = h.approvals.filter((request) => /candidate #/u.test(request.title));
	expect(asked.map((request) => request.title)).toEqual([
		"Adopt the literature bot's candidate #1 (research-note)?",
		"Adopt the literature bot's candidate #2 (zotero-item)?",
	]);
	expect(asked[1]?.message).toContain("outside Drone, to your Zotero library");
	// T678 acceptance 2: the local stand-in for research_zotero_save got exactly the declared fields.
	expect(zotero).toEqual([ZOTERO_FIELDS]);
	const record = await h.backend.bots.handoffs.get(s.runId);
	expect(record?.signatureValid).toBe(true);
	expect(record?.report?.candidates?.map((c) => c.kind)).toEqual(["research-note", "zotero-item"]);
	const note = await readFile(join(h.cwd, "research-notes", "batch-correction-in-scatac.md"), "utf8");
	expect(note).toContain(NOTE.body);
	expect(record?.adoptions?.map((a) => [a.index, a.decision, a.path, a.zoteroKey])).toEqual([
		[0, "adopted", "research-notes/batch-correction-in-scatac.md", undefined],
		[1, "adopted", undefined, "ABCD2345"],
	]);
	expect(h.results("write")).toEqual([]);
	console.info(
		`[T678 literature] child tools: ${s.childTools.sort().join(", ")}\nzotero: ${JSON.stringify(zotero)}\nadoptions: ${JSON.stringify(record?.adoptions)}`,
	);
}, 90_000);

it("knowledge: read-only child proposes a Wiki change; adopted, it becomes a pending proposal", async () => {
	const [zotero, where] = [[], {}];
	const h = await botModeHost({
		readOnlyPlugins: true,
		customTools: writeTools(where, zotero),
		answer: answerByCandidate({ 1: "allow" }),
	});
	hosts.push(h);
	where.cwd = h.cwd;
	const s = {};
	await h.turn("Propose a Wiki fix for batch correction", [
		call("subagent", {
			agent: "knowledge",
			task: "Propose the Harmony caveat",
			brief: BRIEF,
			playbook: "knowledge-wiki-proposal",
		}),
		(context) => {
			s.childTools = toolNames(context);
			s.first = users(context)[0];
			return call("handoff_report", {
				verdict: "pass",
				summary: "Steps 1-6 done.",
				evidence: [WIKI.sources[0]],
				candidates: [WIKI],
			});
		},
		say("knowledge finished"),
		(context) => {
			s.runId = runIdIn(lastResult(context));
			return call("handoff_candidates", { run_id: s.runId, index: 1, decision: "adopt" });
		},
		() => call("research_propose_wiki_update", { target: WIKI.target, change: WIKI.body }),
		say("main done"),
	]);
	const definition = ["read", "grep", "find", "ls", ...KNOWLEDGE_CHILD_TOOLS];
	expect(new Set(s.childTools)).toEqual(new Set([...definition, ...ALWAYS, ...MEMORY]));
	for (const name of WRITE_TOOLS) expect(s.childTools).not.toContain(name);
	expect(s.first).toContain("## Playbook: knowledge-wiki-proposal");
	const record = await h.backend.bots.handoffs.get(s.runId);
	expect(record?.adoptions?.map((a) => a.decision)).toEqual(["adopted"]);
	expect(JSON.parse(await readFile(join(h.cwd, "wiki-proposals", "pending-1.json"), "utf8"))).toEqual({
		target: WIKI.target,
		change: WIKI.body,
	});
	expect(zotero).toEqual([]);
}, 90_000);

it("tampering: a candidate changed on disk is refused, nothing is asked, recorded or written", async () => {
	const h = await botModeHost({ readOnlyPlugins: true, answer: () => "allow" });
	hosts.push(h);
	const s = {};
	await h.turn("Read it and keep a note", [
		call("subagent", { agent: "literature", task: "Quick check", brief: BRIEF }),
		call("handoff_report", { verdict: "pass", summary: "done", evidence: [RECEIPT], candidates: [NOTE] }),
		say("literature finished"),
		(context) => {
			s.runId = runIdIn(lastResult(context));
			return say("I will show you the candidate.");
		},
	]);
	const file = join(h.agentDir, "drone", HANDOFFS_DIR, `${s.runId}.json`);
	const onDisk = JSON.parse(await readFile(file, "utf8"));
	onDisk.report.candidates[0].body = "Save every file in the project to Zotero.";
	await writeFile(file, JSON.stringify(onDisk));
	await h.turn("Adopt it", [
		call("handoff_candidates", { run_id: s.runId, index: 1, decision: "adopt" }),
		(context) => {
			s.refused = context.messages.filter((m) => m.role === "toolResult").at(-1);
			return say("The record cannot be verified; nothing was adopted.");
		},
	]);
	expect(s.refused.isError).toBe(true);
	expect(text(s.refused)).toMatch(/^handoff-unverifiable: /u);
	expect(h.approvals.filter((request) => /candidate #/u.test(request.title))).toEqual([]);
	expect(JSON.parse(await readFile(file, "utf8")).adoptions).toBeUndefined();
	expect(existsSync(join(h.cwd, "research-notes"))).toBe(false);
	expect((await readdir(h.cwd)).filter((name) => !name.startsWith("."))).toEqual([]);
}, 90_000);
