import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, it, vi } from "vitest";
import { DISPATCH_SUGGESTION_TYPE } from "../src/decisions/bot-dispatch";
import { SessionService } from "../src/session-service";
import { confidentAnswers, startFakeDecisionService } from "./decision-fake-server";
import { SHIPPED_BOTS } from "./fixtures/bundled-bots";
import { testKeychain } from "./fixtures/test-keychain";

// T672 acceptance 4 on the real SDK: the user asks the main session for an analysis; the decision
// model (a local fake) suggests the analysis bot; the suggestion reaches the main model's context and
// nothing is dispatched. With the feature off, no suggestion and no request.

const cleanups = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
});

const SUGGESTION =
	"Decision model suggestion: hand this request to the analysis bot's differential-expression playbook (confidence 0.82).";
const REQUEST =
	"Please run a differential expression analysis of treated vs control on the registered count matrix.";

async function host(fake, enabled) {
	const root = await realpath(await mkdtemp(join(tmpdir(), "drone-dispatch-suggest-sdk-")));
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
	const faux = fauxProvider({ provider: "dispatch-suggest-offline", tokensPerSecond: 0 });
	modelRuntime.registerNativeProvider(faux.provider);
	vi.spyOn(modelRuntime, "hasConfiguredAuth").mockReturnValue(true);
	const backend = new SessionService({
		projectTrust: false,
		lazyCapabilities: false,
		bundledBots: SHIPPED_BOTS,
		hostKeyProtector: testKeychain(),
		userDataDir: join(root, "user-data"),
	});
	backend.modelRuntime = modelRuntime;
	cleanups.push(async () => {
		for (const entry of backend.registry.list()) await backend.closeSession(entry.session.sessionId);
		backend.dispose();
		await rm(root, { recursive: true, force: true });
	});
	await backend.decisionModel.saveSettings({
		enabled,
		baseUrl: fake.baseUrl,
		model: "jev-test",
		timeoutMs: 1500,
	});
	await backend.decisionModel.setApiKey("sk-test-decision-key-DO-NOT-LEAK");
	const meta = await backend.createSession({ cwd, provider: faux.provider.id, modelId: faux.getModel().id });
	return { backend, faux, session: backend.registry.get(meta.sessionId).session };
}

const text = (message) =>
	typeof message.content === "string"
		? message.content
		: message.content.map((block) => block.text ?? "").join("");

/** Runs one user turn; returns the user-role texts the main model saw. */
async function turn({ faux, session }) {
	const seen = [];
	faux.setResponses([
		(context) => {
			for (const message of context.messages) if (message.role === "user") seen.push(text(message));
			return fauxAssistantMessage("I will decide how to handle it.");
		},
	]);
	await session.prompt(REQUEST);
	await session.waitForIdle();
	return seen;
}

async function suggestingService() {
	const fake = await startFakeDecisionService((request) => {
		const answers = confidentAnswers(request.body.questions);
		answers.route = {
			type: "choice",
			choice: "analysis/differential-expression",
			probabilities: { "analysis/differential-expression": 0.82 },
			confidence: 0.82,
		};
		return { json: { answers } };
	});
	cleanups.push(fake.close);
	return fake;
}

it("puts the decision model's suggestion into the main session's context, and dispatches nothing", async () => {
	const fake = await suggestingService();
	const main = await host(fake, true);
	const seen = await turn(main);
	expect(seen.some((message) => message.startsWith(SUGGESTION))).toBe(true);
	const routed = fake.requests.filter((request) => "route" in request.body.questions);
	expect(routed).toHaveLength(1);
	expect(routed[0].body.state.request).toBe(REQUEST);
	const custom = main.session.messages.filter((message) => message.customType === DISPATCH_SUGGESTION_TYPE);
	expect(custom).toHaveLength(1);
	expect(custom[0].display).toBe(false);
	// Only a suggestion: no subagent call, no child run.
	expect(main.session.messages.some((message) => message.role === "toolResult")).toBe(false);
	for (const bot of ["analysis", "review"]) expect((await main.backend.bots.index().list(bot)).total).toBe(0);
	console.info(`[T672] suggestion in the main context: ${seen.find((m) => m.startsWith(SUGGESTION))}`);
});

it("with the feature off there is no suggestion and no request", async () => {
	const fake = await suggestingService();
	const main = await host(fake, false);
	const seen = await turn(main);
	expect(seen.some((message) => message.includes("Decision model suggestion"))).toBe(false);
	expect(fake.requests).toHaveLength(0);
});

it("in full access there is no suggestion and no request", async () => {
	const fake = await suggestingService();
	const main = await host(fake, true);
	main.backend.sessionPermissions.setMode(main.session.sessionId, "fullAccess");
	const seen = await turn(main);
	expect(seen.some((message) => message.includes("Decision model suggestion"))).toBe(false);
	expect(fake.requests).toHaveLength(0);
});
