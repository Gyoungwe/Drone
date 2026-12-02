import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import {
	createAgentSession,
	DefaultResourceLoader,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { afterEach, expect, it } from "vitest";

// Pi 1.7.0 starts a run in _startRun: the session is busy while before_agent_start runs, messages sent
// meanwhile join that run, and an abort requested meanwhile aborts it at agent_start. The patched host
// start latch (patch hunk #26) must still snapshot exactly one policy per actual run signal.

const roots = [];
afterEach(async () => {
	await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

function deferred() {
	let resolve;
	const promise = new Promise((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

async function actualSession({ responses, extension, start, boundary = async () => undefined }) {
	const root = await mkdtemp(join(tmpdir(), "drone-run-start-"));
	roots.push(root);
	const settingsManager = SettingsManager.inMemory({});
	const resourceLoader = new DefaultResourceLoader({
		cwd: root,
		agentDir: root,
		settingsManager,
		noExtensions: true,
		noSkills: true,
		noPromptTemplates: true,
		extensionFactories: extension ? [extension] : [],
	});
	await resourceLoader.reload({ resolveProjectTrust: async () => true });
	const modelRuntime = await ModelRuntime.create({
		authPath: join(root, "auth.json"),
		modelsPath: null,
		allowModelNetwork: false,
		refreshOnCreate: false,
	});
	const faux = fauxProvider({ provider: "run-start-offline", tokensPerSecond: 0 });
	modelRuntime.registerNativeProvider(faux.provider);
	await modelRuntime.setRuntimeApiKey(faux.provider.id, "synthetic-offline-key");
	faux.setResponses(responses);
	const starts = [];
	const boundaries = [];
	const { session } = await createAgentSession({
		cwd: root,
		agentDir: root,
		settingsManager,
		resourceLoader,
		modelRuntime,
		model: faux.getModel(),
		sessionManager: SessionManager.inMemory(root),
		tools: [],
		hostDeliveryRunStart: (signal) => {
			starts.push(signal);
			return start?.(signal);
		},
		hostDeliveryBoundary: async (event, signal) => {
			boundaries.push(signal);
			return boundary(event, signal);
		},
	});
	await session.bindExtensions({});
	return { session, faux, starts, boundaries };
}

const assistants = (session) => session.messages.filter((message) => message.role === "assistant");

it("latches once for a run that absorbs a follow-up sent while before_agent_start is pending", async () => {
	const hold = deferred();
	const entered = deferred();
	const triggers = [];
	const { session, starts, boundaries } = await actualSession({
		responses: [fauxAssistantMessage("FIRST"), fauxAssistantMessage("SECOND")],
		extension: (pi) => {
			pi.on("before_agent_start", async (event) => {
				triggers.push(event.messageType);
				entered.resolve();
				await hold.promise;
			});
		},
	});
	const running = session.prompt("first");
	await entered.promise;
	expect(session.isStreaming).toBe(true);
	await session.prompt("second", { streamingBehavior: "followUp" });
	hold.resolve();
	await running;
	await session.waitForIdle();
	expect(triggers).toEqual(["user"]);
	expect(starts).toHaveLength(1);
	expect(boundaries).toHaveLength(2);
	expect(boundaries.every((signal) => signal === starts[0])).toBe(true);
	expect(assistants(session).map((message) => message.content[0]?.text)).toEqual(["FIRST", "SECOND"]);
});

it("still latches a run aborted while starting, so its output is judged under its own aborted signal", async () => {
	const entered = deferred();
	const hold = deferred();
	const { session, starts, boundaries } = await actualSession({
		responses: [fauxAssistantMessage("MUST_NOT_BE_DELIVERED")],
		extension: (pi) => {
			pi.on("before_agent_start", async () => {
				entered.resolve();
				await hold.promise;
			});
		},
	});
	const running = session.prompt("first");
	await entered.promise;
	// abort() waits for the run to settle, so release the held hook before awaiting it.
	const aborting = session.abort();
	hold.resolve();
	await Promise.all([running, aborting]);
	await session.waitForIdle();
	expect(starts).toHaveLength(1);
	expect(starts[0].aborted).toBe(true);
	expect(boundaries.every((signal) => signal === starts[0])).toBe(true);
	expect(JSON.stringify(session.messages)).not.toContain("MUST_NOT_BE_DELIVERED");
});

it("an ordinary run aborted while starting keeps the SDK's own aborted reply, not a delivery failure", async () => {
	const entered = deferred();
	const hold = deferred();
	const { session, starts, boundaries } = await actualSession({
		responses: [fauxAssistantMessage("ORDINARY")],
		// NativeSessionDelivery answers false for a run latched with the ordinary policy.
		boundary: async () => false,
		extension: (pi) => {
			pi.on("before_agent_start", async () => {
				entered.resolve();
				await hold.promise;
			});
		},
	});
	const running = session.prompt("first");
	await entered.promise;
	const aborting = session.abort();
	hold.resolve();
	await Promise.all([running, aborting]);
	await session.waitForIdle();
	expect(starts).toHaveLength(1);
	expect(boundaries).toEqual([starts[0]]);
	const last = assistants(session).at(-1);
	expect(last?.stopReason).toBe("aborted");
	expect(last?.errorMessage).not.toMatch(/Host delivery initialization failed|Final delivery unavailable/u);
});

it("latches an extension triggerTurn run that reaches before_agent_start as a custom message", async () => {
	const triggers = [];
	let api;
	const { session, starts, boundaries } = await actualSession({
		responses: [fauxAssistantMessage("WOKEN")],
		extension: (pi) => {
			api = pi;
			pi.on("before_agent_start", (event) => {
				triggers.push(event.messageType);
			});
		},
	});
	await api.sendMessage(
		{ customType: "plugin-wake", content: "wake", display: false },
		{ triggerTurn: true },
	);
	await session.waitForIdle();
	expect(triggers).toEqual(["custom"]);
	expect(starts).toHaveLength(1);
	expect(boundaries).toEqual([starts[0]]);
	expect(assistants(session).at(-1)?.content[0]?.text).toBe("WOKEN");
});

it("fails closed when the start latch throws: the run aborts and no model text is delivered", async () => {
	const { session, starts, boundaries } = await actualSession({
		responses: [fauxAssistantMessage("PRIVATE_DRAFT")],
		start: () => {
			throw new Error("PRIVATE_START_ERROR");
		},
	});
	await session.prompt("first");
	await session.waitForIdle();
	expect(starts).toHaveLength(1);
	expect(boundaries).toEqual([]);
	const serialized = JSON.stringify(session.messages);
	expect(serialized).not.toContain("PRIVATE_DRAFT");
	expect(serialized).not.toContain("PRIVATE_START_ERROR");
	expect(assistants(session).at(-1)).toMatchObject({
		stopReason: "aborted",
		errorMessage: "Host delivery initialization failed",
	});
});
