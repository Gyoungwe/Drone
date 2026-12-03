import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, it, vi } from "vitest";
import { definitionDigest } from "../src/bots/identity";
import { hostBrief } from "../src/dispatch/brief";
import { startHostDispatch } from "../src/dispatch/host";
import { firstChildMessage } from "../src/handoffs/brief";
import { createBackgroundJobsService } from "../src/services/p5-background-jobs-service";
import { SessionService } from "../src/session-service";
import { manifestFor } from "./fixtures/bundled-bots";

// T663 acceptance 1, 3 and 6 on the real SDK through the production wiring (SessionService +
// startHostDispatch): a global channel message to a shipped bot starts one child run with a
// host-written brief, the handoff names the host and the channel trigger, the run happens in the daily
// space without creating .pi; a message to an unconfirmed user bot waits, raises no prompt even with a
// full-access session open, and runs only after the user confirms it.

const cleanups = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
});

const BOT = (id) =>
	`---\nid: ${id}\nname: ${id}\ndescription: ${id} bot\ntools: [read]\n---\nAnswer briefly.\n`;
const REPORT = fauxToolCall("handoff_report", {
	verdict: "pass",
	summary: "Found two relevant preprints",
	evidence: [{ kind: "check", tool: "search", item: "1", outcome: "passed", label: "检索 第 1 项" }],
});

async function setup() {
	const root = await realpath(await mkdtemp(join(tmpdir(), "drone-dispatch-sdk-")));
	const home = join(root, "home");
	const agentDir = join(root, "agent");
	const bundledDir = join(root, "bundled");
	const project = join(root, "project");
	for (const dir of [home, join(agentDir, "agents"), bundledDir, project])
		await mkdir(dir, { recursive: true });
	await writeFile(join(bundledDir, "literature.md"), BOT("literature"));
	await writeFile(join(agentDir, "agents", "mine.md"), BOT("mine"));
	vi.stubEnv("HOME", home);
	vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
	vi.stubEnv("DRONE_KNOWLEDGE_DIR", undefined);
	const dailyDir = join(home, ".drone", "daily");
	await createBackgroundJobsService({ agentDir, clock: () => new Date() }).setEnabled(dailyDir, true);
	const modelRuntime = await ModelRuntime.create({
		authPath: join(agentDir, "auth.json"),
		modelsPath: null,
		allowModelNetwork: false,
		refreshOnCreate: false,
	});
	const faux = fauxProvider({ provider: "dispatch-offline", tokensPerSecond: 0 });
	modelRuntime.registerNativeProvider(faux.provider);
	vi.spyOn(modelRuntime, "hasConfiguredAuth").mockReturnValue(true);
	const backend = new SessionService({
		projectTrust: false,
		lazyCapabilities: false,
		bundledBots: { dir: bundledDir, digests: manifestFor(bundledDir) },
	});
	backend.modelRuntime = modelRuntime;
	vi.spyOn(backend.modelSettings, "getSubagentModel").mockResolvedValue(
		`${faux.provider.id}/${faux.getModel().id}`,
	);
	const requests = [];
	backend.approvals.onRequest((request) => requests.push(request));
	// The user is around with a full-access session open; the dispatcher must still never prompt.
	const meta = await backend.createSession({
		cwd: project,
		provider: faux.provider.id,
		modelId: faux.getModel().id,
	});
	backend.sessionPermissions.setMode(meta.sessionId, "fullAccess");
	const disposables = [];
	const service = startHostDispatch(backend, { registerDisposable: (d) => disposables.push(d) }, {});
	cleanups.push(async () => {
		for (const d of disposables) await d.dispose();
		for (const entry of backend.registry.list()) await backend.closeSession(entry.session.sessionId);
		backend.dispose();
		await rm(root, { recursive: true, force: true });
	});
	// Messages reach the global channel through the host, which signs them.
	const post = (topic, message) => service.post(topic, message);
	const events = async () => (await service.listEvents({ limit: 200 })).events.reverse();
	// Completion signal: resolves on the first logged row of this kind (subscribe before triggering).
	const nextKind = (kind) =>
		new Promise((resolve) => {
			const off = service.onEvent((event) => {
				if (event.kind !== kind) return;
				off();
				resolve(event);
			});
		});
	return { root, agentDir, dailyDir, backend, service, faux, requests, post, events, nextKind };
}

it("a channel message to a shipped bot runs it once in the daily space with a host brief", async () => {
	const { dailyDir, backend, faux, requests, post, events, nextKind } = await setup();
	faux.setResponses([fauxAssistantMessage(REPORT), fauxAssistantMessage("done")]);
	const message = "@literature find new preprints on scATAC batch correction";
	const completed = nextKind("completed");
	await post("lab", message);
	await completed;
	const log = await events();
	expect(log.map((e) => e.kind)).toEqual(["received", "started", "completed"]);
	const done = log.at(-1);
	expect(done).toMatchObject({
		botId: "literature",
		source: "channel",
		triggerId: "lab#1",
		verdict: "pass",
		project: null,
	});
	const handoff = await backend.bots.handoffs.get(done.handoffId);
	const task = (await backend.bots.index().list("literature")).runs[0];
	expect(handoff).toMatchObject({
		fromBotId: null,
		toBotId: "literature",
		projectDir: null,
		trigger: { by: "host", source: "channel", triggerId: "lab#1", taskId: done.taskId },
		report: { verdict: "pass", author: "bot" },
	});
	const brief = hostBrief({ goal: message, source: "channel", topic: "lab", project: null });
	expect(handoff.brief).toEqual(brief);
	expect(task).toMatchObject({ projectDir: null, handoffId: done.handoffId });
	const transcript = (await readFile(task.sessionFile, "utf8")).split("\n").filter(Boolean).map(JSON.parse);
	const firstUser = transcript.find((entry) => entry.type === "message" && entry.message.role === "user");
	const text = firstUser.message.content.map((block) => block.text ?? "").join("");
	expect(text).toBe(firstChildMessage({ task: `Channel message lab#1:\n\n${message}`, brief }));
	expect(await readdir(dailyDir)).not.toContain(".pi");
	expect(requests).toEqual([]);
}, 60_000);

it("an unconfirmed user bot waits without any prompt (full-access session open) and runs after confirmation", async () => {
	const { agentDir, backend, service, faux, requests, post, events, nextKind } = await setup();
	const waiting = nextKind("awaiting-confirmation");
	await post("lab", "@mine summarise yesterday");
	await waiting;
	// More watcher rounds and re-decisions: the task keeps waiting for the user.
	await service.channel.scan();
	await service.dispatcher.pump();
	await service.dispatcher.pump();
	expect((await events()).map((e) => e.kind)).toEqual(["received", "awaiting-confirmation"]);
	expect(requests).toEqual([]);
	expect((await backend.bots.index().list("mine")).runs).toEqual([]);
	const catchUp = await backend.bots.handoffs.list({ botId: "mine" });
	expect(catchUp.total).toBe(0);
	// The user confirms on the Bots page (BotService.approve → BotRuntime.confirm).
	faux.setResponses([fauxAssistantMessage(REPORT), fauxAssistantMessage("done")]);
	const path = join(agentDir, "agents", "mine.md");
	const completed = nextKind("completed");
	await backend.bots.confirm(path, definitionDigest(BOT("mine")));
	await completed;
	expect((await events()).map((e) => e.kind)).toEqual([
		"received",
		"awaiting-confirmation",
		"started",
		"completed",
	]);
	expect(requests).toEqual([]);
}, 60_000);

it("a message the user sends from the bot page is host-signed and runs the bot; no model tool can send one", async () => {
	const { agentDir, backend, service, faux, requests, events, nextKind } = await setup();
	faux.setResponses([fauxAssistantMessage(REPORT), fauxAssistantMessage("done")]);
	const completed = nextKind("completed");
	await service.postUserMessage({ botId: "literature", text: "看看今天有没有 scATAC 批次校正的新预印本" });
	const done = await completed;
	const written = await readFile(join(agentDir, "drone", "channel", "inbox", "MESSAGES.md"), "utf8");
	expect(written).toMatch(/^## \S+ · host · sig=[0-9a-f]{64}\n\n@literature\n/u);
	expect((await events()).map((e) => e.kind)).toEqual(["received", "started", "completed"]);
	const handoff = await backend.bots.handoffs.get(done.handoffId);
	expect(handoff).toMatchObject({
		trigger: { source: "channel", triggerId: "inbox#1" },
		report: { author: "bot" },
	});
	expect(requests).toEqual([]);
	// The open main session's tools: none of them reaches the user's send method or the global channel.
	const [entry] = backend.registry.list();
	const names = entry.session.getAllTools().map((tool) => tool.name);
	expect(names.length).toBeGreaterThan(5);
	expect(names.filter((name) => /post_?channel|channel_?message|user_?message|inbox/iu.test(name))).toEqual(
		[],
	);
}, 60_000);
