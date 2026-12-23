import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionMeta } from "@drone/shared";
import { expect, it, vi } from "vitest";
import { type NshHostContext, NshHostError } from "../types";
import { createSessionHandlers } from "./sessions";

async function createBudgetFixture(
	onTestFinished: (fn: () => Promise<void> | void) => void,
	sessionOverride: Partial<SessionMeta & { tainted?: boolean; taintSources?: string[] }> = {},
	options: { hasExtensionSwarm?: boolean } = {},
) {
	const rawRoot = await mkdtemp(join(tmpdir(), "drone-swarm-budget-"));
	onTestFinished(() => rm(rawRoot, { recursive: true, force: true }));
	const root = await realpath(rawRoot);
	const agentDir = join(root, "agent");
	const cwd = join(root, "project-a");
	await mkdir(join(agentDir, "pi-bots"), { recursive: true });
	await mkdir(cwd, { recursive: true });

	const promptSpy = vi.fn(async (_sid: string, _text: string) => ({
		kind: "prompt" as const,
		assistantMessageId: "asst-msg-1",
	}));
	const broadcastSpy = vi.fn();
	const emitted: Array<{ type: string; delta?: string; done?: boolean }> = [];
	const sessionMeta = {
		sessionId: "s-swarm",
		cwd,
		name: "Swarm Session",
		botId: "main",
		messageCount: 0,
		createdAt: 1,
		modifiedAt: 1,
		active: true,
		readOnly: false,
		...sessionOverride,
	};
	const sessions = {
		listAllSessions: async () => [sessionMeta],
		listActiveSessionRuntime: () => [{ sessionId: sessionMeta.sessionId, streaming: false }],
		listArchivedSessionIds: async () => [],
		listSubagentSessions: async () => [],
		listSlashCommands: vi.fn(async () =>
			options.hasExtensionSwarm
				? [{ name: "swarm", description: "Ext swarm", source: "extension" as const, supported: true }]
				: [],
		),
		listSlashCommandsForCwd: vi.fn(async () => []),
		broadcastPiBotsEvent: broadcastSpy,
		prompt: promptSpy,
	} as unknown as NonNullable<NshHostContext["backend"]["sessions"]>;

	const ctx: NshHostContext = {
		backend: { sessions },
		agentDir,
		defaultCwd: cwd,
		messageIds: new Map<string, string>(),
		workspaceRoots: new Set([cwd]),
		emitEvent: (ev) => emitted.push(ev as (typeof emitted)[number]),
	};
	return { ctx, emitted, promptSpy, broadcastSpy };
}

it("handles /swarm budget +2m and +500k [planId] in fallback mode, broadcasts authoritative budget.extension event, and rejects invalid/tainted/subagent calls", async ({
	onTestFinished,
}) => {
	const { ctx, promptSpy, broadcastSpy, emitted } = await createBudgetFixture(onTestFinished);
	const handlers = createSessionHandlers(ctx);

	await handlers["sessions.send"]?.("s-swarm", "/swarm budget +2m");
	await handlers["sessions.send"]?.("s-swarm", "/swarm budget +500k plan-alpha");

	expect(promptSpy).not.toHaveBeenCalled();
	expect(broadcastSpy).toHaveBeenCalledTimes(2);
	expect(broadcastSpy.mock.calls[0]?.[0]).toBe("pi-bots:budget.extension/v1");
	expect(broadcastSpy.mock.calls[0]?.[1]).toEqual({
		v: 1,
		sessionId: "s-swarm",
		approved: true,
		deltaTokens: 2_000_000,
	});
	expect(broadcastSpy.mock.calls[1]?.[0]).toBe("pi-bots:budget.extension/v1");
	expect(broadcastSpy.mock.calls[1]?.[1]).toEqual({
		v: 1,
		sessionId: "s-swarm",
		approved: true,
		deltaTokens: 500_000,
		planId: "plan-alpha",
	});
	expect(emitted[0]?.delta).toContain("+2,000,000 tokens（+2m）");
	expect(emitted[1]?.delta).toContain("plan-alpha");
	expect(emitted[1]?.delta).toContain("+500,000 tokens（+500k）");

	for (const badCmd of [
		"/swarm budget",
		"/swarm budget 2m",
		"/swarm budget +0m",
		"/swarm budget -2m",
		"/swarm budget +25m",
		"/swarm budget +2m ../bad",
		"/swarm budget +2m plan-alpha extra",
	]) {
		await expect(handlers["sessions.send"]?.("s-swarm", badCmd)).rejects.toThrow(NshHostError);
	}

	const tainted = await createBudgetFixture(onTestFinished, {
		tainted: true,
		taintSources: ["untrusted.pdf"],
	});
	await expect(
		createSessionHandlers(tainted.ctx)["sessions.send"]?.("s-swarm", "/swarm budget +2m"),
	).rejects.toMatchObject({ name: "NshHostError", code: "FORBIDDEN" });

	const sub = await createBudgetFixture(onTestFinished, {
		sessionKind: "subagent",
		parentSessionId: "parent-1",
	});
	await expect(
		createSessionHandlers(sub.ctx)["sessions.send"]?.("s-swarm", "/swarm budget +2m"),
	).rejects.toMatchObject({ name: "NshHostError", code: "FORBIDDEN" });

	const ro = await createBudgetFixture(onTestFinished, { readOnly: true });
	await expect(
		createSessionHandlers(ro.ctx)["sessions.send"]?.("s-swarm", "/swarm budget +2m"),
	).rejects.toMatchObject({ name: "NshHostError", code: "SESSION_READ_ONLY" });

	const noBus = await createBudgetFixture(onTestFinished);
	delete (noBus.ctx.backend.sessions as { broadcastPiBotsEvent?: unknown }).broadcastPiBotsEvent;
	await expect(
		createSessionHandlers(noBus.ctx)["sessions.send"]?.("s-swarm", "/swarm budget +2m"),
	).rejects.toMatchObject({ name: "NshHostError", code: "SERVICE_UNAVAILABLE" });
});

it("passes /swarm budget through untouched when extension /swarm command is registered", async ({
	onTestFinished,
}) => {
	const { ctx, promptSpy, broadcastSpy } = await createBudgetFixture(
		onTestFinished,
		{},
		{ hasExtensionSwarm: true },
	);
	const handlers = createSessionHandlers(ctx);

	await handlers["sessions.send"]?.("s-swarm", "/swarm budget +2m");

	expect(broadcastSpy).not.toHaveBeenCalled();
	expect(promptSpy).toHaveBeenCalledTimes(1);
	expect(promptSpy.mock.calls[0]?.slice(0, 2)).toEqual(["s-swarm", "/swarm budget +2m"]);
});
