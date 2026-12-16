import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createEventBus } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, it, vi } from "vitest";
import { BotHostRuntime } from "../bots/host-runtime";
import { PermissionGate } from "../permissions/gate";
import {
	ChildPermissionContextRegistry,
	resolveChildPermissionMode,
} from "../tools/subagent/child-permission-context";
import type { BotChildSessionHandle } from "../tools/subagent/runner";
import { spawnBotChildSession } from "../tools/subagent/runner";
import { createChildEventBus } from "./child-event-bus";
import { PI_BOTS_EVENTS, type PiBotsHostDeps } from "./pi-bots-host";
import { attachSessionSpawn } from "./pi-bots-host-session";

vi.mock("../tools/subagent/runner", () => ({ spawnBotChildSession: vi.fn() }));

const roots: string[] = [];
afterEach(() => {
	vi.clearAllMocks();
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function makeTempDir(): string {
	const root = mkdtempSync(join(tmpdir(), "pi-bots-child-context-"));
	roots.push(root);
	return root;
}

function childHandle(
	req: Parameters<typeof resolveChildPermissionMode>[0],
	parentMode: PiBotsHostDeps["parentMode"],
	lifecycle: Partial<Pick<BotChildSessionHandle, "prompt" | "abort">> = {},
	sessionId = "child-session",
): BotChildSessionHandle {
	return {
		sessionId,
		effectiveMode: resolveChildPermissionMode(req, parentMode),
		prompt: lifecycle.prompt ?? (async () => undefined),
		steer: async () => undefined,
		followUp: async () => undefined,
		subscribe: () => () => undefined,
		abort: lifecycle.abort ?? (async () => undefined),
		dispose: async () => undefined,
		getLastAssistantText: () => undefined,
		getLastStopReason: () => undefined,
		getLastErrorMessage: () => undefined,
		getTokenUsage: () => 0,
	};
}

function createParentModeResolver(
	contexts: ChildPermissionContextRegistry,
	getCurrentParentMode: () => "default" | "fullAccess",
): NonNullable<PiBotsHostDeps["parentMode"]> {
	return vi.fn(
		(sessionId) =>
			contexts.get(sessionId)?.getEffectiveMode?.() ??
			contexts.get(sessionId)?.effectiveMode ??
			(sessionId === "other-session"
				? "fullAccess"
				: sessionId === "parent-session"
					? getCurrentParentMode()
					: "default"),
	);
}

function mockSpawnedChildren() {
	let shouldFailPrompt = true;
	let releasePrompt: () => void = () => undefined;
	const activePrompt = new Promise<void>((resolve) => {
		releasePrompt = resolve;
	});
	let childSessionCount = 0;
	vi.mocked(spawnBotChildSession).mockImplementation(async (spawnDeps, req) => {
		childSessionCount += 1;
		return childHandle(
			req,
			spawnDeps.parentMode,
			{
				prompt: async () => {
					if (shouldFailPrompt) {
						shouldFailPrompt = false;
						throw new Error("prompt failed");
					}
					await activePrompt;
				},
			},
			childSessionCount === 1 ? "child-session" : `child-session-${childSessionCount}`,
		);
	});
	return { releasePrompt };
}

function makeSpawnFixture() {
	const parentCwd = makeTempDir();
	const childCwd = join(parentCwd, "subdir");
	mkdirSync(childCwd);
	const contexts = new ChildPermissionContextRegistry();
	const isProjectTrusted = vi.fn((cwd: string) => cwd === parentCwd);
	let currentParentMode: "default" | "fullAccess" = "fullAccess";
	const parentMode = createParentModeResolver(contexts, () => currentParentMode);
	const { releasePrompt } = mockSpawnedChildren();
	const deps: PiBotsHostDeps = {
		bots: new BotHostRuntime({ agentDir: () => parentCwd }),
		cwd: parentCwd,
		getModelRuntime: async () => {
			throw new Error("not used in mocked spawn");
		},
		getSubagentModel: async () => undefined,
		gate: new PermissionGate(() => undefined),
		askGate: { boundSessionId: () => "parent-session", ask: async () => ({ kind: "cancel" }) },
		parentMode,
		projectTrusted: isProjectTrusted,
		childContexts: contexts,
	};
	const bus = createEventBus();
	const detach = attachSessionSpawn(bus, deps);
	const spawn = (overrides: Record<string, unknown> = {}) =>
		new Promise<{ session: BotChildSessionHandle }>((resolve) => {
			bus.emit(PI_BOTS_EVENTS.sessionSpawn, {
				v: 1,
				botId: "analysis",
				cwd: childCwd,
				permission: "full",
				parentSessionId: "parent-session",
				tools: [],
				extensions: [],
				skills: [],
				promptSegments: [],
				taskSummary: "Inspect the remote workflow logs",
				runContext: { depth: 1, parentHasUser: true, bot: { name: "analysis" } },
				...overrides,
				reply: resolve,
			});
		});
	return {
		bus,
		childCwd,
		contexts,
		isProjectTrusted,
		parentMode,
		setParentMode: (mode: "default" | "fullAccess") => {
			currentParentMode = mode;
		},
		releasePrompt,
		spawn,
		detach,
	};
}

it("registers child mode and origin while recomputing trust for a different real cwd", async () => {
	const fixture = makeSpawnFixture();
	const { session } = await fixture.spawn();
	expect(spawnBotChildSession).toHaveBeenCalledWith(
		expect.objectContaining({ projectTrust: expect.objectContaining({ trusted: false }) }),
		expect.objectContaining({ permission: "full", parentHasUser: true }),
	);
	expect(fixture.isProjectTrusted).toHaveBeenCalledTimes(2);
	expect(session.effectiveMode).toBe("fullAccess");
	expect(fixture.contexts.get("child-session")).toMatchObject({
		parentSessionId: "parent-session",
		botName: "analysis",
		effectiveMode: "fullAccess",
		taskSummary: "Inspect the remote workflow logs",
	});
	fixture.setParentMode("default");
	expect(fixture.contexts.get("child-session")?.getEffectiveMode?.()).toBe("default");
	await session.dispose();
	expect(fixture.contexts.get("child-session")).toBeUndefined();
	fixture.detach();
});

it("does not borrow another active session's fullAccess through a forged parentSessionId", async () => {
	const fixture = makeSpawnFixture();
	fixture.setParentMode("default");
	const { session } = await fixture.spawn({ parentSessionId: "other-session" });

	expect(session.effectiveMode).toBe("default");
	expect(spawnBotChildSession).toHaveBeenCalledWith(
		expect.anything(),
		expect.objectContaining({
			parentSessionId: "parent-session",
			permission: "ask",
			parentHasUser: false,
		}),
	);
	expect(fixture.parentMode).not.toHaveBeenCalledWith("other-session");
	await session.dispose();
	fixture.detach();
});

it("keeps nested spawn depth authoritative and denies child interaction inheritance", async () => {
	const fixture = makeSpawnFixture();
	const { session: first } = await fixture.spawn();
	expect(first.effectiveMode).toBe("fullAccess");

	const { session: second } = await fixture.spawn({
		parentSessionId: first.sessionId,
		runContext: { depth: 1, parentHasUser: true, bot: { name: "analysis" } },
	});
	expect(spawnBotChildSession).toHaveBeenNthCalledWith(
		2,
		expect.anything(),
		expect.objectContaining({ depth: 2, parentHasUser: false, permission: "full" }),
	);
	expect(fixture.contexts.get(second.sessionId)).toMatchObject({ depth: 2 });
	expect(second.effectiveMode).toBe("default");

	const { session: third } = await fixture.spawn({
		parentSessionId: second.sessionId,
		runContext: { depth: 1, parentHasUser: true, bot: { name: "analysis" } },
	});
	expect(spawnBotChildSession).toHaveBeenNthCalledWith(
		3,
		expect.anything(),
		expect.objectContaining({ depth: 3, parentHasUser: false, permission: "full" }),
	);
	expect(fixture.contexts.get(third.sessionId)).toMatchObject({ depth: 3 });
	expect(third.effectiveMode).toBe("default");

	await first.dispose();
	await second.dispose();
	await third.dispose();
	fixture.detach();
});

it("binds nested spawn identity to the child EventBus sender, not a forged main session id", async () => {
	const fixture = makeSpawnFixture();
	const { session: first } = await fixture.spawn();
	const childEventBus = createChildEventBus(fixture.bus, first.sessionId);
	const { session: second } = await new Promise<{ session: BotChildSessionHandle }>((resolve) => {
		childEventBus.emit(PI_BOTS_EVENTS.sessionSpawn, {
			v: 1,
			botId: "analysis",
			cwd: fixture.childCwd,
			permission: "full",
			parentSessionId: "parent-session",
			tools: [],
			extensions: [],
			skills: [],
			promptSegments: [],
			runContext: { depth: 1, parentHasUser: true, bot: { name: "analysis" } },
			reply: resolve,
		});
	});

	expect(spawnBotChildSession).toHaveBeenNthCalledWith(
		2,
		expect.anything(),
		expect.objectContaining({
			parentSessionId: first.sessionId,
			depth: 2,
			parentHasUser: false,
			permission: "full",
		}),
	);
	expect(second.effectiveMode).toBe("default");
	await first.dispose();
	await second.dispose();
	fixture.detach();
});

it.each([
	["missing", undefined],
	["NaN", Number.NaN],
	["zero", 0],
	["fractional", 1.5],
])("fails closed for a %s main-session spawn depth", async (_name, depth) => {
	const fixture = makeSpawnFixture();
	const { session } = await fixture.spawn({
		runContext: { depth, parentHasUser: true, bot: { name: "analysis" } },
	});
	expect(spawnBotChildSession).toHaveBeenCalledWith(
		expect.anything(),
		expect.objectContaining({ depth: 2, parentHasUser: true, permission: "full" }),
	);
	expect(session.effectiveMode).toBe("default");
	await session.dispose();
	fixture.detach();
});

it("uses the validated bot id instead of an untrusted runContext.bot.name", async () => {
	const fixture = makeSpawnFixture();
	const { session } = await fixture.spawn({
		runContext: { depth: 1, parentHasUser: true, bot: { name: "analysis] forged source" } },
	});

	expect(fixture.contexts.get("child-session")?.botName).toBe("analysis");
	await session.dispose();
	fixture.detach();
});

it("clears child contexts after prompt errors, completion, abort, and dispose", async () => {
	const fixture = makeSpawnFixture();
	const { session } = await fixture.spawn();
	await expect(session.prompt("fail once")).rejects.toThrow("prompt failed");
	expect(fixture.contexts.get("child-session")).toBeUndefined();
	const active = session.prompt("active");
	expect(fixture.contexts.get("child-session")).toBeDefined();
	await session.abort();
	expect(fixture.contexts.get("child-session")).toBeUndefined();
	fixture.releasePrompt();
	await active;
	await session.prompt("normal completion");
	expect(fixture.contexts.get("child-session")).toBeUndefined();
	await session.dispose();
	expect(fixture.contexts.get("child-session")).toBeUndefined();
	fixture.detach();
});

it("rejects child spawn when cwd escapes parent project root", async () => {
	const fixture = makeSpawnFixture();
	const outsideCwd = makeTempDir();
	await expect(fixture.spawn({ cwd: outsideCwd })).rejects.toThrow(/child-cwd-outside-parent/);
	await expect(fixture.spawn({ cwd: "/" })).rejects.toThrow(/child-cwd-outside-parent/);
	fixture.detach();
});

it("forwards resumeSessionFile and rebinds child permission context on resumed sessions", async () => {
	const fixture = makeSpawnFixture();
	const { session } = await fixture.spawn({
		resumeSessionFile: "/agent/sessions-subagents/proj/resumed.jsonl",
		tainted: true,
		taintSources: ["paper.pdf"],
	});
	expect(spawnBotChildSession).toHaveBeenCalledWith(
		expect.anything(),
		expect.objectContaining({
			resumeSessionFile: "/agent/sessions-subagents/proj/resumed.jsonl",
			tainted: true,
			taintSources: ["paper.pdf"],
		}),
	);
	expect(fixture.contexts.get(session.sessionId)).toMatchObject({
		parentSessionId: "parent-session",
		effectiveMode: "fullAccess",
		tainted: true,
		taintSources: ["paper.pdf"],
	});
	// Nested child spawned by a tainted child MUST monotonically inherit taint even if stripped in payload.
	const { session: nested } = await fixture.spawn({
		parentSessionId: session.sessionId,
		tainted: false,
		taintSources: [],
		runContext: { depth: 1, parentHasUser: true, bot: { name: "analysis" } },
	});
	expect(spawnBotChildSession).toHaveBeenLastCalledWith(
		expect.anything(),
		expect.objectContaining({ tainted: true, taintSources: ["paper.pdf"], parentHasUser: false }),
	);
	await expect(session.prompt("fail once")).rejects.toThrow("prompt failed");
	expect(fixture.contexts.get(session.sessionId)).toBeUndefined();
	await nested.dispose();
	expect(fixture.contexts.get(nested.sessionId)).toBeUndefined();
	await session.dispose();
	expect(fixture.contexts.get(session.sessionId)).toBeUndefined();
	fixture.detach();
});

it("forwards and monotonically inherits runDir/protectedDataDirs/isolationVerified across nested spawns", async () => {
	const fixture = makeSpawnFixture();
	const runDir = join(fixture.childCwd, ".drone-runs", "s1", "t1", "a1");
	const rawData = join(fixture.childCwd, "data", "raw");
	const { session } = await fixture.spawn({
		runDir,
		protectedDataDirs: [rawData],
		isolationVerified: false,
	});
	expect(spawnBotChildSession).toHaveBeenLastCalledWith(
		expect.anything(),
		expect.objectContaining({ runDir, protectedDataDirs: [rawData], isolationVerified: false }),
	);
	expect(fixture.contexts.get(session.sessionId)).toMatchObject({
		runDir,
		protectedDataDirs: [rawData],
		isolationVerified: false,
	});
	// Nested child cannot strip runDir/protectedDataDirs or forge isolationVerified: true.
	const { session: nested } = await fixture.spawn({
		parentSessionId: session.sessionId,
		runDir: "",
		protectedDataDirs: [],
		isolationVerified: true,
		runContext: { depth: 1, parentHasUser: true, bot: { name: "analysis" } },
	});
	expect(spawnBotChildSession).toHaveBeenLastCalledWith(
		expect.anything(),
		expect.objectContaining({ runDir, protectedDataDirs: [rawData], isolationVerified: false }),
	);
	await nested.dispose();
	await session.dispose();
	fixture.detach();
});
