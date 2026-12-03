import { mkdir, mkdtemp, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BotRuntime } from "../../src/bots/runtime";
import { makeHandoffCandidatesTool } from "../../src/handoffs/candidates-tool";
import { HANDOFFS_DIR } from "../../src/handoffs/store";
import type { SubagentDefinition } from "../../src/tools/subagent/agents";
import { testKeychain } from "./test-keychain";

// T676/T678 unit host for handoff_candidates: a real BotRuntime with a test keychain, a literature run
// with an open handoff, a scripted confirmation gate, and a tool context whose executeTool is a local fake
// standing in for the main session's research_zotero_save (nothing leaves the process).

const literature: SubagentDefinition = {
	name: "literature",
	description: "",
	tools: ["read"],
	systemPrompt: "",
	source: "builtin",
	bot: {
		id: "literature",
		state: "ready",
		issues: [],
		approval: "builtin",
		confirmedBefore: false,
		main: false,
		overridesBuiltin: false,
	},
};
const brief = { goal: "g", scope: "s", acceptance: "a", verification: "v", deliverables: "d" };

export const RECEIPT = { kind: "receipt", id: "rcpt-1", label: "reading receipt rcpt-1" };
export const NOTE = {
	kind: "research-note",
	title: "ATAC batch methods",
	body: "Harmony and scVI compared.",
	sources: [RECEIPT],
};
export const ZOTERO_FIELDS = {
	title: "Batch correction benchmarks",
	doi: "10.1234/batch.2024",
	item_type: "journalArticle",
	creators: [{ last_name: "Smith", first_name: "Jane" }, { name: "scATAC Consortium" }],
	date: "2024",
	url: "https://example.org/batch",
	tags: ["atac", "batch"],
};
export const ZOTERO = {
	kind: "zotero-item",
	title: "Smith 2024",
	body: "Benchmarks four batch-correction methods; cited by the review.",
	zotero: ZOTERO_FIELDS,
	sources: [RECEIPT],
};

export interface ZoteroCall {
	name: string;
	args: unknown;
}

type Outcome = { isError: boolean; result: { content: unknown[]; details?: unknown } };

export async function candidatesHost(roots: string[]) {
	const root = await realpath(await mkdtemp(join(tmpdir(), "drone-candidates-")));
	roots.push(root);
	const agentDir = join(root, "agent");
	const cwd = join(root, "project");
	await mkdir(agentDir);
	await mkdir(cwd);
	await writeFile(join(cwd, "paper.md"), "text\n");
	const bots = new BotRuntime({
		agentDir: () => agentDir,
		keyProtector: () => testKeychain(),
		keyDir: () => root,
	});
	const session = { sessionId: "child-1", sessionManager: { appendCustomEntry: () => undefined } };
	const handle = await bots.runs.start({ agent: literature, task: "read", cwd, brief }, session);
	const runId = bots.runs.liveIdentity(session.sessionId)?.runId ?? "";
	const recorder = bots.runs.handoffs;
	if (!recorder || !handle) throw new Error("no recorder");
	const asked: Array<{ title: string; message: string; meta?: unknown }> = [];
	const zoteroCalls: ZoteroCall[] = [];
	const state = {
		answer: true,
		during: async (): Promise<unknown> => undefined,
		zotero: (): Outcome => ({
			isError: false,
			result: {
				content: [{ type: "text", text: "saved" }],
				details: { status: "saved", zoteroKey: "ABCD2345" },
			},
		}),
	};
	const gate = {
		confirm: async (title: string, message: string, meta?: unknown) => {
			asked.push({ title, message, meta });
			await state.during();
			return state.answer;
		},
	};
	const tool = makeHandoffCandidatesTool(recorder, gate);
	const ctx = {
		cwd,
		executeTool: async (name: string, args: unknown) => {
			zoteroCalls.push({ name, args });
			return { toolCall: { type: "toolCall", id: "n/1", name, arguments: {} }, ...state.zotero() };
		},
	};
	const call = async (input: { run_id: string; index?: number; decision?: "adopt" | "decline" }) => {
		const result = await tool.execute("t", input, undefined, undefined, ctx as never);
		return result.content.map((block) => ("text" in block ? block.text : "")).join("");
	};
	const file = join(agentDir, "drone", HANDOFFS_DIR, `${runId}.json`);
	return { bots, cwd, recorder, runId, handle, asked, call, file, tool, zoteroCalls, state };
}
