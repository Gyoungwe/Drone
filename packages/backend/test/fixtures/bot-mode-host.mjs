import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { vi } from "vitest";
import { MemoryStore } from "../../src/memory/store";
import { SessionService } from "../../src/session-service";
import { startFakeDecisionService } from "../decision-fake-server";
import { manifestFor, SHIPPED_BOTS_DIR } from "./bundled-bots";
import { readOnlyExtensionRoot } from "./read-only-plugins.mjs";
import { testKeychain } from "./test-keychain";

/**
 * T673 bot-mode scenario host: the production SessionService over a copy of the shipped bots (manifest
 * built from the copy, so `editBots` can add schedules before it), a signing keychain, a memory store,
 * an offline scripted model, and optionally a local fake decision service. Nothing leaves 127.0.0.1.
 */

export const BRIEF = {
	goal: "Which genes change between treated and control?",
	scope: "Only the registered counts v3; do not realign",
	acceptance: "Result table with every column and the contrast direction declared",
	verification: "Readiness check passes and the evidence manifest validates",
	deliverables: "Where the results and the manifest are, and what deviated from the plan",
};

export const text = (message) =>
	typeof message.content === "string"
		? message.content
		: message.content.map((block) => block.text ?? "").join("");
export const users = (context) => context.messages.filter((m) => m.role === "user").map(text);
export const say = (content) => fauxAssistantMessage(content);
export const call = (name, args) => fauxAssistantMessage(fauxToolCall(name, args));
export const calls = (...pairs) =>
	fauxAssistantMessage(
		pairs.map(([name, args]) => fauxToolCall(name, args)),
		{ stopReason: "toolUse" },
	);

/** A child transcript (JSONL written by the runner): user texts and tool results in order. */
export async function transcriptOf(file) {
	const entries = (await readFile(file, "utf8")).split("\n").filter(Boolean).map(JSON.parse);
	const messages = entries.filter((entry) => entry.type === "message").map((entry) => entry.message);
	return {
		users: messages.filter((m) => m.role === "user").map(text),
		tools: messages
			.filter((m) => m.role === "toolResult")
			.map((m) => ({ tool: m.toolName, isError: m.isError === true, text: text(m) })),
	};
}

async function decisionService(answer, cleanups) {
	if (!answer) return undefined;
	const fake = await startFakeDecisionService((request) => ({ json: { answers: answer(request) } }));
	cleanups.push(fake.close);
	return fake;
}

/** Collects each host approval request and answers it with `answer(request)` ("allow" / "deny"). */
function recordApprovals(backend, answer) {
	const requests = [];
	backend.approvals.onRequest((request) => {
		requests.push(request);
		queueMicrotask(() => backend.approvals.respond(request.id, answer(request)));
	});
	return requests;
}

/** Temp folders: home, agent dir (with user bots), project, and a copy of the shipped bots plus its manifest. */
async function folders(options) {
	const root = await realpath(await mkdtemp(join(tmpdir(), "drone-bot-mode-")));
	const paths = {
		root,
		home: join(root, "home"),
		agentDir: join(root, "agent"),
		cwd: join(root, "project"),
		bundledDir: join(root, "bots"),
	};
	for (const dir of [paths.home, join(paths.agentDir, "agents"), paths.cwd])
		await mkdir(dir, { recursive: true });
	await cp(SHIPPED_BOTS_DIR, paths.bundledDir, { recursive: true });
	await options.editBots?.(paths.bundledDir, root);
	const digests = manifestFor(paths.bundledDir);
	for (const [name, content] of Object.entries(options.userBots ?? {}))
		await writeFile(join(paths.agentDir, "agents", `${name}.md`), content);
	vi.stubEnv("HOME", paths.home);
	vi.stubEnv("PI_CODING_AGENT_DIR", paths.agentDir);
	vi.stubEnv("DRONE_KNOWLEDGE_DIR", undefined);
	return { ...paths, digests };
}

/** The production SessionService over those folders with an offline scripted model and a memory store. */
async function backendFor(paths, options = {}) {
	const modelRuntime = await ModelRuntime.create({
		authPath: join(paths.agentDir, "auth.json"),
		modelsPath: null,
		allowModelNetwork: false,
		refreshOnCreate: false,
	});
	const faux = fauxProvider({ provider: "bot-mode-offline", tokensPerSecond: 0 });
	modelRuntime.registerNativeProvider(faux.provider);
	vi.spyOn(modelRuntime, "hasConfiguredAuth").mockReturnValue(true);
	const memory = new MemoryStore(join(paths.agentDir, "drone", "memory", "memory.db"));
	const holder = {};
	const extensionRoot = options.readOnlyPlugins ? await readOnlyExtensionRoot(paths.root) : undefined;
	const backend = new SessionService({
		...(extensionRoot
			? {
					desktopIntegration: {
						appendSystemPrompt: [],
						additionalSkillPaths: [],
						extensionPackageRoots: [extensionRoot],
					},
				}
			: {}),
		...(options.customTools ? { customTools: options.customTools } : {}),
		projectTrust: false,
		lazyCapabilities: false,
		bundledBots: { dir: paths.bundledDir, digests: paths.digests },
		memory,
		hostKeyProtector: testKeychain(),
		userDataDir: join(paths.root, "user-data"),
	});
	holder.backend = backend;
	backend.modelRuntime = modelRuntime;
	vi.spyOn(backend.modelSettings, "getSubagentModel").mockResolvedValue(
		`${faux.provider.id}/${faux.getModel().id}`,
	);
	const close = async () => {
		for (const entry of backend.registry.list()) await backend.closeSession(entry.session.sessionId);
		backend.dispose();
		memory.close();
		await rm(paths.root, { recursive: true, force: true });
	};
	return { backend, faux, memory, close };
}

/** Saves the decision settings against the local fake (switched on unless `decisionEnabled: false`). */
async function configureDecision(backend, fake, options) {
	if (!fake) return;
	await backend.decisionModel.saveSettings({
		enabled: options.decisionEnabled !== false,
		baseUrl: fake.baseUrl,
		model: "jev-test",
		timeoutMs: 1500,
	});
	await backend.decisionModel.setApiKey("sk-test-bot-mode-scenarios");
}

/** The main session plus helpers: `turn` runs one scripted user turn, `results` lists its tool results. */
async function mainSession(backend, faux, cwd, mode) {
	const meta = await backend.createSession({ cwd, provider: faux.provider.id, modelId: faux.getModel().id });
	backend.sessionPermissions.setMode(meta.sessionId, mode ?? "fullAccess");
	const session = backend.registry.get(meta.sessionId).session;
	/** Main and child sessions share the one scripted queue, in the order the turns happen. */
	const turn = async (prompt, script) => {
		faux.setResponses(script);
		await session.prompt(prompt);
		await session.waitForIdle();
	};
	const results = (name) =>
		session.messages.filter((m) => m.role === "toolResult" && (!name || m.toolName === name));
	return { session, turn, results };
}

/**
 * Options: `editBots(dir, root)` changes the shipped copy before its manifest is built; `userBots` are
 * written to the user's agents folder; `decision(request)` turns the fake decision service on with those
 * answers (`decisionEnabled: false` saves it switched off); `answer(request)` answers host approval
 * requests (default "deny"); `mode` is the main session's permission mode (default full access);
 * `readOnlyPlugins` gives child sessions the T676 read-only plugin stand-in; `customTools` are host tools of
 * the main session (stand-ins for plugin write tools).
 */
export async function botModeHost(options = {}) {
	const paths = await folders(options);
	const { backend, faux, memory, close } = await backendFor(paths, options);
	const cleanups = [close];
	const fake = await decisionService(options.decision, cleanups);
	await configureDecision(backend, fake, options);
	const approvals = recordApprovals(backend, options.answer ?? (() => "deny"));
	const main = await mainSession(backend, faux, paths.cwd, options.mode);
	const dispose = async () => {
		for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	};
	const { digests: _digests, ...dirs } = paths;
	return { ...dirs, backend, faux, memory, fake, approvals, ...main, dispose };
}
