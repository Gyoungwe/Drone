import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, it, vi } from "vitest";
import { SessionService } from "../src/session-service";
import { SHIPPED_BOTS } from "./fixtures/bundled-bots";

// T657 round 2: the host dialog for a user-level definition shows in full-access mode too, comes
// through the real approval channel the renderer answers, and is asked once per process and content.

const cleanups = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
});

async function host(answer) {
	const root = await realpath(await mkdtemp(join(tmpdir(), "drone-bot-fullaccess-")));
	const agentDir = join(root, "agent");
	const cwd = join(root, "project");
	await mkdir(join(agentDir, "agents"), { recursive: true });
	await mkdir(cwd);
	await writeFile(
		join(agentDir, "agents", "helper.md"),
		"---\nname: helper\ndescription: h\ntools: read\n---\nAnswer.\n",
	);
	vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
	vi.stubEnv("DRONE_KNOWLEDGE_DIR", undefined);
	const modelRuntime = await ModelRuntime.create({
		authPath: join(agentDir, "auth.json"),
		modelsPath: null,
		allowModelNetwork: false,
		refreshOnCreate: false,
	});
	const faux = fauxProvider({ provider: "bot-fullaccess-offline", tokensPerSecond: 0 });
	modelRuntime.registerNativeProvider(faux.provider);
	vi.spyOn(modelRuntime, "hasConfiguredAuth").mockReturnValue(true);
	const backend = new SessionService({
		projectTrust: false,
		lazyCapabilities: false,
		bundledBots: SHIPPED_BOTS,
	});
	backend.modelRuntime = modelRuntime;
	const requests = [];
	backend.approvals.onRequest((request) => {
		requests.push(request);
		queueMicrotask(() => backend.approvals.respond(request.id, answer(request)));
	});
	cleanups.push(async () => {
		for (const entry of backend.registry.list()) await backend.closeSession(entry.session.sessionId);
		backend.dispose();
		await rm(root, { recursive: true, force: true });
	});
	const meta = await backend.createSession({ cwd, provider: faux.provider.id, modelId: faux.getModel().id });
	backend.sessionPermissions.setMode(meta.sessionId, "fullAccess");
	const session = backend.registry.get(meta.sessionId).session;
	const dispatch = async (task) => {
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("subagent", { agent: "helper", task })),
			fauxAssistantMessage(`child: ${task}`),
			fauxAssistantMessage("parent done"),
		]);
		await session.prompt(`Ask helper: ${task}`);
		await session.waitForIdle();
		return session.messages
			.filter((message) => message.role === "toolResult" && message.toolName === "subagent")
			.at(-1);
	};
	return { requests, dispatch };
}

it("asks in full-access mode, once per process, and runs the bot after a yes", async () => {
	const { requests, dispatch } = await host(() => "allow");
	const first = await dispatch("one");
	expect(first?.isError, JSON.stringify(first?.content)).toBe(false);
	const second = await dispatch("two");
	expect(second?.isError).toBe(false);
	const asked = requests.filter((request) => request.title.startsWith("Run bot"));
	expect(asked).toHaveLength(1);
	expect(asked[0]?.message).toContain("helper.md");
}, 60_000);

it("does not run the bot when the user says no in full-access mode", async () => {
	const { requests, dispatch } = await host(() => "deny");
	const result = await dispatch("one");
	expect(result?.isError).toBe(true);
	expect(JSON.stringify(result?.content)).toContain("bot-needs-approval");
	expect(requests.filter((request) => request.title.startsWith("Run bot"))).toHaveLength(1);
}, 60_000);
