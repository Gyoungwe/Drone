import { createHash } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, it, vi } from "vitest";
import { playbookSteps } from "../src/handoffs/playbooks";
import { MemoryStore } from "../src/memory/store";
import { SessionService } from "../src/session-service";
import { SHIPPED_BOTS, SHIPPED_BOTS_DIR } from "./fixtures/bundled-bots";
import { testKeychain } from "./fixtures/test-keychain";

// T664 acceptance 5, 7, 9, 10, 11 and 20 on the real SDK, main session in full-access mode, scripted
// model: analysis bot writes a result → delivery refused → review bot reports an issue → still refused →
// fixed and reviewed again → delivered. Each review runs in a fresh session.

const cleanups = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
});

const BRIEF = {
	goal: "Which genes change between treated and control?",
	scope: "The registered counts only",
	acceptance: "Result table with adjusted p-values",
	verification: "Review bot passes it",
	deliverables: "Result table path",
};
const BAD_TABLE = "gene\tlog2_fold_change\tp_value\tadjusted_p_value\nG1\t1.2\t0.001\t\n";
const GOOD_TABLE = "gene\tlog2_fold_change\tp_value\tadjusted_p_value\nG1\t1.2\t0.001\t0.01\n";

async function host() {
	const root = await realpath(await mkdtemp(join(tmpdir(), "drone-review-gate-sdk-")));
	const agentDir = join(root, "agent");
	const cwd = join(root, "project");
	await mkdir(agentDir);
	await mkdir(cwd);
	vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
	vi.stubEnv("DRONE_KNOWLEDGE_DIR", undefined);
	const modelRuntime = await ModelRuntime.create({
		authPath: join(agentDir, "auth.json"),
		modelsPath: null,
		allowModelNetwork: false,
		refreshOnCreate: false,
	});
	const faux = fauxProvider({ provider: "review-gate-offline", tokensPerSecond: 0 });
	modelRuntime.registerNativeProvider(faux.provider);
	vi.spyOn(modelRuntime, "hasConfiguredAuth").mockReturnValue(true);
	const memory = new MemoryStore(join(agentDir, "memory", "memory.db"));
	const backend = new SessionService({
		projectTrust: false,
		lazyCapabilities: false,
		bundledBots: SHIPPED_BOTS,
		memory,
		// T666: analysis and review are dispatchable only with a working keychain to sign handoff records.
		hostKeyProtector: testKeychain(),
		userDataDir: join(root, "user-data"),
	});
	backend.modelRuntime = modelRuntime;
	cleanups.push(async () => {
		for (const entry of backend.registry.list()) await backend.closeSession(entry.session.sessionId);
		backend.dispose();
		memory.close();
		await rm(root, { recursive: true, force: true });
	});
	const meta = await backend.createSession({ cwd, provider: faux.provider.id, modelId: faux.getModel().id });
	backend.sessionPermissions.setMode(meta.sessionId, "fullAccess");
	return { backend, faux, cwd, session: backend.registry.get(meta.sessionId).session };
}

const text = (message) =>
	typeof message.content === "string"
		? message.content
		: message.content.map((block) => block.text ?? "").join("");
const users = (context) => context.messages.filter((message) => message.role === "user").map(text);
const say = (content) => fauxAssistantMessage(content);
const call = (name, args) => fauxAssistantMessage(fauxToolCall(name, args));

async function childTools(result) {
	const file = result.details.results[0].artifactPaths.jsonlPath;
	const entries = (await readFile(file, "utf8")).split("\n").filter(Boolean).map(JSON.parse);
	return entries
		.filter((entry) => entry.type === "message" && entry.message.role === "toolResult")
		.map((entry) => ({
			tool: entry.message.toolName,
			isError: entry.message.isError,
			text: text(entry.message),
		}));
}

/** Scripted model turns (main session and children share one queue); `state` collects what children saw. */
function analysisTurns(state) {
	return [
		// The main session has no handoff_report: it cannot report for any bot's work.
		call("handoff_report", { verdict: "pass", summary: "forged", evidence: [] }),
		call("subagent", { agent: "main", task: "find papers", brief: BRIEF }),
		call("subagent", { agent: "analysis", task: "Run differential expression", brief: BRIEF }),
		(context) => {
			state.seen.analysis = users(context);
			const dir = /nowhere else: (.+)\n/.exec(state.seen.analysis[0])?.[1] ?? "";
			state.file = join(dir, "de.tsv");
			return call("write", { path: state.file, content: BAD_TABLE });
		},
		// The analysis bot cannot pass its own work off as reviewed: its report lands on its own handoff.
		() =>
			call("handoff_report", {
				verdict: "pass",
				summary: "1–7 done",
				evidence: [state.evidence()],
				to: "review",
			}),
		() => say("analysis finished"),
		() => call("deliver_files", { files: [{ path: state.file }] }),
	];
}

function reviewTurns(state, key, work) {
	return [
		() =>
			call("subagent", {
				agent: "review",
				task: "Review the DE table",
				brief: BRIEF,
				review_files: [state.file],
			}),
		(context) => {
			state.seen[key] = users(context);
			return work();
		},
		...(key === "review1" ? [() => issueReport(state)] : []),
		() => say("review finished"),
	];
}

/** The first review tries every tool it must not have, then reports an issue. */
const tryForbiddenTools = (state) =>
	fauxAssistantMessage([
		fauxToolCall("write", { path: state.file, content: GOOD_TABLE }),
		fauxToolCall("edit", { path: state.file, edits: [{ oldText: "G1", newText: "G2" }] }),
		fauxToolCall("compute_route", {}),
		fauxToolCall("bash", { command: `echo x > ${state.file}` }),
		fauxToolCall("memory_save", { name: "x", content: "y" }),
		fauxToolCall("memory_search", { query: "counts" }),
	]);

const issueReport = (state) =>
	call("handoff_report", {
		verdict: "issue",
		summary: "Steps 1–6 done. Evidence validation tools were not used.",
		evidence: [state.evidence()],
		findings: [
			{ summary: "adjusted p-value empty", evidence: [{ ...state.evidence(), row: 2 }] },
			{ summary: "batch effect looks weak" },
		],
	});

function script(state) {
	return [
		...analysisTurns(state),
		...reviewTurns(state, "review1", () => tryForbiddenTools(state)),
		() => call("deliver_files", { files: [{ path: state.file }] }),
		() => call("write", { path: state.file, content: GOOD_TABLE }),
		...reviewTurns(state, "review2", () =>
			call("handoff_report", { verdict: "pass", summary: "Steps 1–6 done.", evidence: [state.evidence()] }),
		),
		() => call("deliver_files", { files: [{ path: state.file }] }),
		say("all done"),
	];
}

const playbook = (name) => readFile(join(SHIPPED_BOTS_DIR, "playbooks", name, "SKILL.md"), "utf8");
const BAD_HASH = createHash("sha256").update(BAD_TABLE).digest("hex");

/** First messages: results folder, playbook steps word for word, host-hashed files under review. */
async function expectFirstMessages(state) {
	const { seen, file } = state;
	expect(seen.analysis[0]).toContain("## Results folder");
	expect(seen.analysis[0]).toContain(
		`## Playbook: differential-expression\n\nFollow these steps in order. In the handoff_report summary, go through them by number and say for each one whether you did it.\n${playbookSteps(await playbook("differential-expression")).join("\n")}`,
	);
	expect(seen.review1[0]).toContain(playbookSteps(await playbook("result-review")).join("\n"));
	expect(seen.review1[0]).toContain(`- ${file} (sha256 ${BAD_HASH}, ${Buffer.byteLength(BAD_TABLE)} bytes)`);
}

/** Handoffs: the analysis report stayed on the analysis handoff; the finding without evidence was dropped. */
async function expectHandoffs(backend, session, cwd, state) {
	const handoffs = (
		await backend.bots.handoffs.list({ parentSessionId: session.sessionId, limit: 10 })
	).handoffs.reverse();
	expect(handoffs.map((record) => [record.toBotId, record.report?.verdict])).toEqual([
		["analysis", "pass"],
		["review", "issue"],
		["review", "pass"],
	]);
	const [analysisRecord, firstReview, secondReview] = handoffs;
	expect(analysisRecord?.resultDir).toBe(join(cwd, "analysis-results", analysisRecord?.handoffId ?? ""));
	expect(firstReview?.report).toMatchObject({ droppedFindings: 1, author: "bot" });
	expect(firstReview?.reviewFiles?.[0]?.sha256).toBe(BAD_HASH);
	expect(secondReview?.independence).toMatchObject({ independent: false });
	expect(secondReview?.gateRefs).toHaveLength(1);
	expect(firstReview?.gateRefs).toHaveLength(0);
	// Rule 1: the second review starts in a fresh session with only its own first message.
	expect(state.seen.review2).toHaveLength(1);
	expect(state.seen.review2[0]).not.toContain("batch effect looks weak");
	expect(secondReview?.childSessionId).not.toBe(firstReview?.childSessionId);
}

it("runs the whole line: refused, reviewed with an issue, refused, fixed, reviewed, delivered", async () => {
	const { backend, faux, cwd, session } = await host();
	const state = { seen: {}, file: "" };
	state.evidence = () => ({ kind: "file", path: state.file, label: "result table" });
	faux.setResponses(script(state));
	await session.prompt("Analyse and deliver");
	await session.waitForIdle();
	const results = session.messages.filter((message) => message.role === "toolResult");
	const named = (name) => results.filter((message) => message.toolName === name);

	expect(text(results[0])).toContain("Tool handoff_report not found");
	// The main bot is not among the dispatchable agents at all (literature is dispatchable since T676).
	expect(text(named("subagent")[0])).toContain(`Unknown subagent agent "main"`);
	const [refused, stillRefused, delivered] = named("deliver_files");
	expect(refused.isError).toBe(true);
	expect(text(refused)).toContain("no review record: the review bot has not reviewed this file");
	expect(text(refused)).toContain("Next step: hand these files to the review bot");
	expect(stillRefused.isError).toBe(true);
	expect(text(stillRefused)).toContain("the review found issues with this file");
	expect(delivered.isError, text(delivered)).toBe(false);
	expect(delivered.details.files[0]).toMatchObject({ path: state.file, review: { independent: false } });
	await expectFirstMessages(state);

	// The review bot has no write, edit, compute, shell or memory-writing tool; it can still read memory.
	const reviewRuns = named("subagent").filter((message) => message.details?.results?.[0]?.agent === "review");
	const tried = await childTools(reviewRuns[0]);
	for (const tool of ["write", "edit", "compute_route", "bash", "memory_save"])
		expect(tried.find((item) => item.tool === tool)?.text).toContain(`Tool ${tool} not found`);
	expect(tried.find((item) => item.tool === "memory_search")?.text).not.toContain("not found");
	expect(await readFile(state.file, "utf8")).toBe(GOOD_TABLE);
	await expectHandoffs(backend, session, cwd, state);
}, 120_000);

it("refuses the analysis work when its results folder cannot be created; the bot never starts (review)", async () => {
	const { faux, cwd, session } = await host();
	await writeFile(join(cwd, "analysis-results"), "a plain file where the results folder should go\n");
	const seen = [];
	faux.setResponses([
		call("subagent", { agent: "analysis", task: "Run differential expression", brief: BRIEF }),
		(context) => {
			seen.push(users(context)[0]);
			return say("main done");
		},
	]);
	await session.prompt("Analyse");
	await session.waitForIdle();
	const [result] = session.messages.filter((message) => message.role === "toolResult");
	expect(result.isError, text(result)).toBe(true);
	expect(text(result)).toContain(
		"analysis-result-dir-unavailable: Drone could not set up the results folder",
	);
	expect(text(result)).toContain("the analysis bot was not started");
	// The next model turn after the dispatch is the main session's own: the child was never prompted.
	expect(seen).toEqual(["Analyse"]);
}, 60_000);

it("refuses the delivered result again once its review record is changed outside Drone (T666)", async () => {
	const { backend, faux, session } = await host();
	const state = { seen: {}, file: "" };
	state.evidence = () => ({ kind: "file", path: state.file, label: "result table" });
	const handoffsDir = join(backend.bots.agentDir(), "bot-handoffs");
	/** Break the signature of the passing review record with plain file operations, then deliver again. */
	const breakThenDeliver = () => {
		for (const name of readdirSync(handoffsDir)) {
			const path = join(handoffsDir, name);
			const record = JSON.parse(readFileSync(path, "utf8"));
			if (record.toBotId !== "review" || record.report?.verdict !== "pass") continue;
			record.signature = `${record.signature.startsWith("0") ? "1" : "0"}${record.signature.slice(1)}`;
			writeFileSync(path, JSON.stringify(record));
		}
		return call("deliver_files", { files: [{ path: state.file }] });
	};
	faux.setResponses([...script(state).slice(0, -1), breakThenDeliver, say("all done")]);
	await session.prompt("Analyse and deliver");
	await session.waitForIdle();
	const deliveries = session.messages.filter(
		(message) => message.role === "toolResult" && message.toolName === "deliver_files",
	);
	expect(deliveries.map((message) => message.isError)).toEqual([true, true, false, true]);
	expect(text(deliveries[3])).toContain(
		"the review record cannot be verified (it may have been changed outside Drone)",
	);
	expect(text(deliveries[3])).toContain("have it reviewed again");
}, 120_000);
