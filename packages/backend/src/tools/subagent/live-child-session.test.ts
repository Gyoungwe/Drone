import { expect, it, vi } from "vitest";
import type { AgentSession } from "../../session-engine/sdk";
import { createLiveChildSessionControls } from "./live-child-session";
import type { SpawnBotChildDeps, SpawnBotChildRequest } from "./runner";

const req = {
	botId: "analysis",
	runId: "run-1",
	parentSessionId: "parent-1",
	cwd: "/project",
} as SpawnBotChildRequest;

it("resolves a host-started child prompt only after the child run is idle, like native session.prompt", async () => {
	let markIdle: (() => void) | undefined;
	const idle = new Promise<void>((resolve) => {
		markIdle = resolve;
	});
	const session = { sessionId: "child-1", waitForIdle: vi.fn(() => idle) } as unknown as AgentSession;
	const startLiveSubagentSession = vi.fn(async () => undefined);
	const controls = await createLiveChildSessionControls(
		{ startLiveSubagentSession } as unknown as SpawnBotChildDeps,
		req,
		session,
		async () => undefined,
		() => undefined,
	);
	let settled = false;
	const prompt = controls.prompt("brief").then(() => {
		settled = true;
	});
	await vi.waitFor(() =>
		expect(startLiveSubagentSession).toHaveBeenCalledWith("child-1", "parent-1", "brief"),
	);
	await Promise.resolve();
	expect(settled).toBe(false);
	markIdle?.();
	await prompt;
	expect(settled).toBe(true);
});

it("disposes the new SDK session when another owner already registered the child id", async () => {
	const dispose = vi.fn();
	const session = { sessionId: "child-1", dispose } as unknown as AgentSession;
	const registerLiveSubagentSession = vi.fn(() => {
		throw new Error("Session child-1 is already registered by another owner");
	});
	await expect(
		createLiveChildSessionControls(
			{ registerLiveSubagentSession } as unknown as SpawnBotChildDeps,
			req,
			session,
			async () => undefined,
			() => undefined,
		),
	).rejects.toThrow("already registered by another owner");
	expect(dispose).toHaveBeenCalledOnce();
});
