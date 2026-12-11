import { expect, it, vi } from "vitest";
import type { RegisteredSession } from "./registry";
import { SessionRegistry } from "./registry";

function entry(sessionId: string, runId: string): RegisteredSession {
	return {
		session: { sessionId } as RegisteredSession["session"],
		unsubscribe: vi.fn(),
		cwd: "/project",
		sessionKind: "subagent",
		parentSessionId: "parent-1",
		botName: "analysis",
		runId,
	};
}

it("keeps one live AgentSession owner per child id and supports parent-scoped lookup", () => {
	const registry = new SessionRegistry();
	const child = entry("child-1", "run-1");
	registry.addLiveSubagent(child);
	registry.addLiveSubagent(child);
	expect(registry.get("child-1")).toBe(child);
	expect(registry.listSubagents("parent-1")).toEqual([child]);
	expect(registry.listSubagents("parent-2")).toEqual([]);
	expect(() => registry.addLiveSubagent(entry("child-1", "run-1"))).toThrow(
		"A different live session already owns child id child-1",
	);
	expect(() => registry.addLiveSubagent({ ...child, parentSessionId: "parent-2" })).toThrow(
		"A different live session already owns child id child-1",
	);
});
