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

// T669 block 2: a subagent child's bash goes through the same decision-model risk review as the
// main session — through the real subagent tool, runner and child permission gate.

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
		lazyCapabilities: false,
		bundledBots: SHIPPED_BOTS,
	});
	backend.modelRuntime = modelRuntime;
	await backend.decisionModel.saveSettings({
		enabled,
		baseUrl: service.baseUrl,
		model: "jev-test",
		timeoutMs: 1500,
	});
	await backend.decisionModel.setApiKey("sk-test-child-risk");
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

it("feature on: the child's allowed bash is reviewed and tightened to a question", async () => {
	const { service, ran, childAsks } = await host({ enabled: true, mode: "default" });
	expect(ran).toBe(false);
	// Only the tool-risk review is counted; since T676 the main session's delegation landing also asks.
	expect(
		service.requests.map((request) => request.body.state).filter((state) => "toolName" in state),
	).toEqual([{ toolName: "bash", command: "echo tidy > tidy.txt" }]);
	expect(childAsks).toHaveLength(1);
	expect(childAsks[0].title).toContain("risk-review bash");
	expect(childAsks[0].message).toContain("Decision model: may delete or overwrite files (0.97).");
}, 60_000);

it("parent in full access: the child's review sends nothing", async () => {
	const { service, ran, childAsks } = await host({ enabled: true, mode: "fullAccess" });
	expect(service.requests).toHaveLength(0);
	expect(childAsks).toHaveLength(0);
	expect(ran).toBe(true);
}, 60_000);
