import { expect, it } from "vitest";
import type { RegisteredSession } from "../session/registry";
import { isCommandTarget } from "./wait-composition";

const entry = (overrides: Partial<RegisteredSession>): RegisteredSession => ({
	session: { sessionId: "s" } as RegisteredSession["session"],
	cwd: "/project",
	unsubscribe: () => undefined,
	...overrides,
});

it("never routes wait or answer commands into a live pi-bots child session", () => {
	const child = entry({ sessionKind: "subagent", parentSessionId: "parent-1", runId: "run-1" });
	const main = entry({ sessionKind: "main" });
	expect([child, main].find(isCommandTarget)).toBe(main);
	expect(isCommandTarget(entry({ readOnly: true }))).toBe(false);
	expect(isCommandTarget(entry({}))).toBe(true);
	expect(isCommandTarget(undefined)).toBe(false);
});
