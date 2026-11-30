import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BotRunRecord } from "@drone/shared";
import { afterEach, expect, it } from "vitest";
import { BOT_IDENTITY_CUSTOM_TYPE } from "../src/bots/run-tracker";
import { BotRuntime } from "../src/bots/runtime";
import type { SubagentDefinition } from "../src/tools/subagent/agents";

const roots: string[] = [];
afterEach(async () => {
	await Promise.all(roots.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const agent: SubagentDefinition = {
	name: "literature",
	description: "",
	tools: ["read"],
	systemPrompt: "",
	source: "builtin",
	path: "/bundle/bots/literature.md",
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

function child(id: string) {
	const entries: Array<{ type: string; data: unknown }> = [];
	return {
		entries,
		session: {
			sessionId: id,
			sessionFile: `/sessions/${id}.jsonl`,
			sessionManager: { appendCustomEntry: (type: string, data: unknown) => entries.push({ type, data }) },
		},
	};
}

async function runtime(primary: string[] = []) {
	const agentDir = await mkdtemp(join(tmpdir(), "drone-bot-runs-"));
	roots.push(agentDir);
	return new BotRuntime({ agentDir: () => agentDir, isPrimarySession: (id) => primary.includes(id) });
}

it("records one complete index entry per run and an identity entry in the child session", async () => {
	const bots = await runtime(["parent-1"]);
	const { session, entries } = child("child-1");
	const handle = await bots.runs.start({ agent, cwd: "/proj", indexParentSessionId: "parent-1" }, session);
	expect(bots.runs.isWorking("literature")).toBe(true);
	expect(await bots.identityForSession("child-1")).toMatchObject({ botId: "literature", role: "child" });
	expect(entries).toEqual([
		{
			type: BOT_IDENTITY_CUSTOM_TYPE,
			data: expect.objectContaining({ v: 1, botId: "literature", name: "literature", source: "builtin" }),
		},
	]);
	await handle?.finish({ exitCode: 0, artifactPaths: { jsonlPath: "/sessions/child-1.jsonl" } }, false);
	const page = await bots.index().list("literature");
	expect(page.total).toBe(1);
	const run = page.runs[0] as BotRunRecord;
	expect(Object.keys(run).sort()).toEqual(
		[
			"botId",
			"botName",
			"childSessionId",
			"endedAt",
			"parentSessionId",
			"projectDir",
			"runId",
			"sessionFile",
			"source",
			"startedAt",
			"status",
		].sort(),
	);
	expect(run).toMatchObject({ status: "done", parentSessionId: "parent-1", projectDir: "/proj" });
	expect(bots.runs.isWorking("literature")).toBe(false);
	// After the run, the identity still resolves through the index; the primary session is the main bot.
	expect(await bots.identityForSession("child-1")).toMatchObject({ botId: "literature", runId: run.runId });
	expect(await bots.identityForSession("parent-1")).toMatchObject({ botId: "main", role: "main" });
	expect(await bots.identityForSession("unknown")).toBeUndefined();
});

it("keeps the run going when the index cannot be written", async () => {
	const failing = {
		begin: async () => {
			throw new Error("disk full");
		},
		finish: async () => {
			throw new Error("disk full");
		},
		list: async () => ({ runs: [], total: 0, offset: 0 }),
		findByChildSession: async () => undefined,
	};
	const bots = new BotRuntime({ agentDir: () => "/unused", runIndex: () => failing });
	const { session } = child("child-2");
	const handle = await bots.runs.start({ agent, cwd: "/proj" }, session);
	await expect(
		handle?.finish({ exitCode: 1, error: "boom", artifactPaths: {} }, false),
	).resolves.toBeUndefined();
	expect(bots.runs.isWorking("literature")).toBe(false);
});

it("records aborted and failed outcomes", async () => {
	const bots = await runtime();
	const a = await bots.runs.start({ agent, cwd: "" }, child("c-a").session);
	await a?.finish({ exitCode: 1, artifactPaths: {} }, true);
	const b = await bots.runs.start({ agent, cwd: "/p" }, child("c-b").session);
	await b?.finish({ exitCode: 1, error: "model error", artifactPaths: {} }, false);
	const runs = (await bots.index().list("literature")).runs;
	expect(runs.map((run) => [run.childSessionId, run.status, run.projectDir])).toEqual([
		["c-b", "error", "/p"],
		["c-a", "aborted", null],
	]);
});

it("does not index definitions built in-process without a bot identity", async () => {
	const bots = await runtime();
	const plain = { ...agent, bot: undefined };
	expect(await bots.runs.start({ agent: plain, cwd: "/p" }, child("c").session)).toBeUndefined();
});

it("marks runs left running by the previous process as interrupted on start, without deleting them", async () => {
	const bots = await runtime();
	await bots.runs.start({ agent, cwd: "/p" }, child("crashed").session);
	const done = await bots.runs.start({ agent, cwd: "/p" }, child("finished").session);
	await done?.finish({ exitCode: 0, artifactPaths: {} }, false);
	expect(await bots.recoverInterruptedRuns()).toBe(1);
	const runs = (await bots.index().list("literature")).runs;
	expect(runs.map((run) => [run.childSessionId, run.status])).toEqual([
		["finished", "done"],
		["crashed", "interrupted"],
	]);
	expect(await bots.recoverInterruptedRuns()).toBe(0);
});
