import { existsSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, it, vi } from "vitest";
import { SessionService } from "../src/session-service";
import { confidentAnswers, startFakeDecisionService } from "./decision-fake-server";
import { SHIPPED_BOTS } from "./fixtures/bundled-bots";

// T727 row 8: the decision-model risk review is retired. Even with the decision model on and answering
// "deletes files", a subagent child's rule-allowed bash runs without a question and no tool-risk request
// leaves — through the real subagent tool, runner and child permission gate.

const cleanups = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
});

async function host({ enabled, mode }) {
	const root = await realpath(await mkdtemp(join(tmpdir(), "drone-child-risk-sdk-")));
	const agentDir = join(root, "agent");
	const cwd = join(root, "project");
	await mkdir(join(agentDir, "agents"), { recursive: true });
	await mkdir(cwd);
	await writeFile(
		join(agentDir, "agents", "helper.md"),
		"---\nname: helper\ndescription: h\ntools: bash\n---\nDo it.\n",
	);
	vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
	vi.stubEnv("DRONE_KNOWLEDGE_DIR", undefined);
	const service = await startFakeDecisionService((request) => ({
		json: { answers: confidentAnswers(request.body.questions, ["deletesFiles"]) },
	}));
	const modelRuntime = await ModelRuntime.create({
		authPath: join(agentDir, "auth.json"),
		modelsPath: null,
		allowModelNetwork: false,
		refreshOnCreate: false,
	});
	const faux = fauxProvider({ provider: "child-risk-offline", tokensPerSecond: 0 });
	modelRuntime.registerNativeProvider(faux.provider);
	vi.spyOn(modelRuntime, "hasConfiguredAuth").mockReturnValue(true);
	const backend = new SessionService({
		projectTrust: false,
		bundledBots: SHIPPED_BOTS,
	});
	backend.modelRuntime = modelRuntime;
	// Legacy settings and keys cannot activate a classifier without the optional extension.
	await writeFile(
		join(agentDir, "decision-model.json"),
		JSON.stringify({ enabled, baseUrl: service.baseUrl }),
	);
	expect(backend.fastbrain).toBeUndefined();
	const requests = [];
	backend.approvals.onRequest((request) => {
		requests.push(request);
		const answer = request.title.startsWith("[helper]") ? "deny" : "allow";
		queueMicrotask(() => backend.approvals.respond(request.id, answer));
	});
	cleanups.push(async () => {
		for (const entry of backend.registry.list()) await backend.closeSession(entry.session.sessionId);
		backend.dispose();
		await service.close();
		await rm(root, { recursive: true, force: true });
	});
	const meta = await backend.createSession({ cwd, provider: faux.provider.id, modelId: faux.getModel().id });
	backend.sessionPermissions.setMode(meta.sessionId, mode);
	const session = backend.registry.get(meta.sessionId).session;
	faux.setResponses([
		fauxAssistantMessage(fauxToolCall("subagent", { agent: "helper", task: "tidy" })),
		fauxAssistantMessage(fauxToolCall("bash", { command: "echo tidy > tidy.txt" })),
		fauxAssistantMessage("child done"),
		fauxAssistantMessage("parent done"),
	]);
	await session.prompt("Ask helper to tidy");
	await session.waitForIdle();
	const ran = existsSync(join(cwd, "tidy.txt"));
	return { service, ran, childAsks: requests.filter((request) => request.title.startsWith("[helper]")) };
}

it("feature off: the child's allowed bash runs without a question and nothing is sent", async () => {
	const { service, ran, childAsks } = await host({ enabled: false, mode: "default" });
	expect(service.requests).toHaveLength(0);
	expect(childAsks).toHaveLength(0);
	expect(ran).toBe(true);
}, 60_000);

it("feature on: the child's allowed bash still runs without a question and is never sent for review", async () => {
	const { service, ran, childAsks } = await host({ enabled: true, mode: "default" });
	expect(ran).toBe(true);
	// Since T676 the main session's delegation landing may still ask the decision model; no tool-risk request.
	expect(
		service.requests.map((request) => request.body.state).filter((state) => "toolName" in state),
	).toEqual([]);
	expect(childAsks).toHaveLength(0);
}, 60_000);

it("parent in full access: the child's review sends nothing", async () => {
	const { service, ran, childAsks } = await host({ enabled: true, mode: "fullAccess" });
	expect(service.requests).toHaveLength(0);
	expect(childAsks).toHaveLength(0);
	expect(ran).toBe(true);
}, 60_000);
