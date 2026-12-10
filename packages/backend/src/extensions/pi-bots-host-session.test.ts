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
): BotChildSessionHandle {
	return {
		sessionId: "child-session",
		effectiveMode: resolveChildPermissionMode(req, parentMode),
		prompt: async () => undefined,
		subscribe: () => () => undefined,
		abort: async () => undefined,
		dispose: async () => undefined,
		getLastAssistantText: () => undefined,
		getLastStopReason: () => undefined,
		getLastErrorMessage: () => undefined,
		getTokenUsage: () => 0,
	};
}

it("registers child mode and origin while recomputing trust for a different real cwd", async () => {
	const parentCwd = makeTempDir();
	const childCwd = makeTempDir();
	const contexts = new ChildPermissionContextRegistry();
	const isProjectTrusted = vi.fn((cwd: string) => cwd === parentCwd);
	const parentMode: NonNullable<PiBotsHostDeps["parentMode"]> = (sessionId) =>
		contexts.get(sessionId)?.effectiveMode ?? (sessionId === "parent-session" ? "fullAccess" : "default");
	vi.mocked(spawnBotChildSession).mockImplementation(async (spawnDeps, req) =>
		childHandle(req, spawnDeps.parentMode),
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
	const resultPromise = new Promise<{ session: BotChildSessionHandle }>((resolve) => {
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
	const { session } = await resultPromise;

	expect(spawnBotChildSession).toHaveBeenCalledWith(
		expect.objectContaining({ projectTrusted: false }),
		expect.objectContaining({ permission: "full", parentHasUser: true }),
	);
	expect(isProjectTrusted).toHaveBeenCalledTimes(2);
	expect(session.effectiveMode).toBe("fullAccess");
	expect(contexts.get("child-session")).toMatchObject({
		parentSessionId: "parent-session",
		botName: "analysis",
		effectiveMode: "fullAccess",
		taskSummary: "Inspect the remote workflow logs",
	});
	await session.dispose();
	expect(contexts.get("child-session")).toBeUndefined();
	detach();
});
