import { mkdir, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, it, vi } from "vitest";
import { BOT_IDENTITY_CUSTOM_TYPE } from "../src/bots/run-tracker";
import { BotRuntime } from "../src/bots/runtime";
import { SessionTraces } from "../src/session/traces";
import { SessionService } from "../src/session-service";
import { runSubagent } from "../src/tools/subagent/runner";

// T657 step 5: every bot run still starts a fresh child session, writes an identity entry into it,
// and adds one entry to the cross-session run index; index failures never fail the run.

const cleanups = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0)) await cleanup();
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
});

const literature = {
	name: "literature",
	description: "",
	tools: ["read"],
	systemPrompt: "Answer briefly.",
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

async function setup(runIndex) {
	const root = await realpath(await mkdtemp(join(tmpdir(), "drone-bot-runner-")));
	const agentDir = join(root, "agent");
	const cwd = join(root, "project");
	await mkdir(agentDir);
	await mkdir(cwd);
	vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
	const runtime = await ModelRuntime.create({
		authPath: join(agentDir, "auth.json"),
		modelsPath: null,
		allowModelNetwork: false,
		refreshOnCreate: false,
	});
	const faux = fauxProvider({ provider: "bot-runner-offline", tokensPerSecond: 0 });
	runtime.registerNativeProvider(faux.provider);
	vi.spyOn(runtime, "hasConfiguredAuth").mockReturnValue(true);
	const bots = new BotRuntime({ agentDir: () => agentDir, ...(runIndex ? { runIndex } : {}) });
	cleanups.push(() => rm(root, { recursive: true, force: true }));
	const run = async (task) => {
		faux.setResponses([fauxAssistantMessage(`done: ${task}`)]);
		return runSubagent(
			{
				getModelRuntime: async () => runtime,
				getSubagentModel: async () => undefined,
				gate: { confirm: async () => false },
				traces: new SessionTraces(),
				bots,
			},
			{
				agent: literature,
				task,
				cwd,
				projectTrusted: true,
				model: faux.getModel(),
				parentSessionId: "parent-1",
			},
		);
	};
	return { bots, run, cwd };
}

it("indexes each run, marks the child session with its bot, and starts a new session every time", async () => {
	const { bots, run, cwd } = await setup();
	const first = await run("first");
	const second = await run("second");
	expect(first.exitCode, first.error).toBe(0);
	expect(second.exitCode, second.error).toBe(0);
	expect(first.sessionId).not.toBe(second.sessionId);
	expect(first.artifactPaths.jsonlPath).not.toBe(second.artifactPaths.jsonlPath);
	const page = await bots.index().list("literature");
	expect(page.total).toBe(2);
	const record = page.runs.find((entry) => entry.childSessionId === first.sessionId);
	expect(record).toEqual({
		runId: expect.any(String),
		botId: "literature",
		botName: "literature",
		source: "builtin",
		parentSessionId: "parent-1",
		childSessionId: first.sessionId,
		projectDir: cwd,
		startedAt: expect.any(Number),
		endedAt: expect.any(Number),
		status: "done",
		sessionFile: first.artifactPaths.jsonlPath,
	});
	const lines = (await readFile(first.artifactPaths.jsonlPath, "utf8"))
		.split("\n")
		.filter(Boolean)
		.map(JSON.parse);
	const identity = lines.find(
		(line) => line.type === "custom" && line.customType === BOT_IDENTITY_CUSTOM_TYPE,
	);
	expect(identity?.data).toMatchObject({
		v: 1,
		botId: "literature",
		name: "literature",
		source: "builtin",
		runId: record?.runId,
	});
	expect(await bots.identityForSession(first.sessionId)).toMatchObject({
		botId: "literature",
		runId: record?.runId,
	});
}, 60_000);

it("still finishes the run when the run index cannot be written", async () => {
	const failing = {
		begin: async () => {
			throw new Error("index unavailable");
		},
		finish: async () => {
			throw new Error("index unavailable");
		},
		list: async () => ({ runs: [], total: 0, offset: 0 }),
		findByChildSession: async () => undefined,
	};
	const { run } = await setup(() => failing);
	const result = await run("index down");
	expect(result.exitCode, result.error).toBe(0);
	expect(result.content).toBe("done: index down");
}, 60_000);

it("refuses an unconfirmed definition before any session starts when the user does not confirm", async () => {
	const { run, bots } = await setup();
	const saved = { ...literature.bot };
	Object.assign(literature.bot, { state: "unapproved", approval: "pending", digest: "a".repeat(64) });
	try {
		await expect(run("nope")).rejects.toThrow(/^bot-needs-approval:/);
	} finally {
		literature.bot = saved;
	}
	expect((await bots.index().list("literature")).total).toBe(0);
}, 60_000);

it("keeps a finished child's bot identity after the child session is opened read-only", async () => {
	const root = await realpath(await mkdtemp(join(tmpdir(), "drone-bot-identity-")));
	const agentDir = join(root, "agent");
	const cwd = join(root, "project");
	await mkdir(agentDir);
	await mkdir(cwd);
	vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
	const runtime = await ModelRuntime.create({
		authPath: join(agentDir, "auth.json"),
		modelsPath: null,
		allowModelNetwork: false,
		refreshOnCreate: false,
	});
	const faux = fauxProvider({ provider: "bot-identity-offline", models: [{ id: "m" }] });
	runtime.registerNativeProvider(faux.provider);
	vi.spyOn(runtime, "hasConfiguredAuth").mockReturnValue(true);
	const backend = new SessionService({ projectTrust: false });
	backend.modelRuntime = runtime;
	cleanups.push(async () => {
		for (const entry of backend.registry.list()) await backend.closeSession(entry.session.sessionId);
		backend.dispose();
		await rm(root, { recursive: true, force: true });
	});
	const main = await backend.createSession({ cwd, provider: faux.provider.id, modelId: "m" });
	faux.setResponses([fauxAssistantMessage("done")]);
	const result = await runSubagent(
		{
			getModelRuntime: async () => runtime,
			getSubagentModel: async () => undefined,
			gate: { confirm: async () => false },
			traces: new SessionTraces(),
			bots: backend.bots,
		},
		{
			agent: literature,
			task: "t",
			cwd,
			projectTrusted: true,
			model: faux.getModel(),
			parentSessionId: main.sessionId,
		},
	);
	const childId = (await backend.bots.index().list("literature")).runs[0]?.childSessionId;
	expect(await backend.bots.identityForSession(main.sessionId)).toMatchObject({
		botId: "main",
		role: "main",
	});
	expect(await backend.bots.identityForSession(childId)).toMatchObject({
		botId: "literature",
		role: "child",
	});
	// Viewing the finished run registers it read-only; it must not turn into the main bot.
	const opened = await backend.openSession(result.artifactPaths.jsonlPath);
	expect(opened.sessionId).toBe(childId);
	expect(await backend.bots.identityForSession(childId)).toMatchObject({
		botId: "literature",
		role: "child",
	});
}, 60_000);
