import { mkdtempSync, rmSync } from "node:fs";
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
): BotChildSessionHandle {
	return {
		sessionId: "child-session",
		effectiveMode: resolveChildPermissionMode(req, parentMode),
		prompt: lifecycle.prompt ?? (async () => undefined),
		subscribe: () => () => undefined,
		abort: lifecycle.abort ?? (async () => undefined),
		dispose: async () => undefined,
		getLastAssistantText: () => undefined,
		getLastStopReason: () => undefined,
		getLastErrorMessage: () => undefined,
		getTokenUsage: () => 0,
	};
}

function makeSpawnFixture() {
	const parentCwd = makeTempDir();
	const childCwd = makeTempDir();
	const contexts = new ChildPermissionContextRegistry();
	const isProjectTrusted = vi.fn((cwd: string) => cwd === parentCwd);
	let currentParentMode: "default" | "fullAccess" = "fullAccess";
	let shouldFailPrompt = true;
	let releasePrompt: () => void = () => undefined;
	const activePrompt = new Promise<void>((resolve) => {
		releasePrompt = resolve;
	});
	const parentMode: NonNullable<PiBotsHostDeps["parentMode"]> = (sessionId) =>
		contexts.get(sessionId)?.getEffectiveMode?.() ??
		contexts.get(sessionId)?.effectiveMode ??
		(sessionId === "parent-session" ? currentParentMode : "default");
	vi.mocked(spawnBotChildSession).mockImplementation(async (spawnDeps, req) =>
		childHandle(req, spawnDeps.parentMode, {
			prompt: async () => {
				if (shouldFailPrompt) {
					shouldFailPrompt = false;
					throw new Error("prompt failed");
				}
				await activePrompt;
			},
		}),
	);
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
	const spawn = () =>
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
				reply: resolve,
			});
		});
	return {
		childCwd,
		contexts,
		isProjectTrusted,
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
		expect.objectContaining({ projectTrusted: false }),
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
