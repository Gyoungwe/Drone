import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PermissionMode } from "@drone/shared";
import { afterEach, expect, it, vi } from "vitest";
import { createDroneRuntime } from "../runtime";
import { SessionTraces } from "../session/traces";
import { createHostEventBus, type SessionExtensionDependencies } from "./extensions";

const roots: string[] = [];

afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

it("ignores ask and SSH policy events from an unregistered session without querying its mode", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "drone-host-bus-session-"));
	roots.push(cwd);
	const runtime = createDroneRuntime();
	const getGlobalMode = vi.fn((_sessionId: string): PermissionMode => "fullAccess");
	const ask = vi.fn(async () => ({ kind: "cancel" as const }));
	const deps: SessionExtensionDependencies = {
		runtime,
		getModelRuntime: async () => {
			throw new Error("not used in this test");
		},
		getSubagentModel: async () => undefined,
		parentMode: getGlobalMode,
		traces: new SessionTraces(),
		onEvent: () => undefined,
		setMcpStatus: () => undefined,
	};
	const bus = createHostEventBus(deps, cwd, {
		askGate: { boundSessionId: () => "session-A", ask },
		modeRef: { current: "default" },
	});
	const askClaim = vi.fn(() => true);
	const askReply = vi.fn(() => true);
	const policyClaim = vi.fn();
	const policyReply = vi.fn();

	bus.emit("pi-core:ask/v1", {
		v: 1,
		sessionId: "foreign-session",
		toolCallId: "ask-foreign",
		questions: [],
		claim: askClaim,
		reply: askReply,
	});
	bus.emit("pi-lab-tools:remote-policy/v1", {
		v: 1,
		sessionId: "foreign-session",
		tool: "ssh",
		command: "hostname",
		host: "example.org",
		claim: policyClaim,
		reply: policyReply,
	});

	expect(ask).not.toHaveBeenCalled();
	expect(askClaim).not.toHaveBeenCalled();
	expect(askReply).not.toHaveBeenCalled();
	expect(policyClaim).not.toHaveBeenCalled();
	expect(policyReply).not.toHaveBeenCalled();
	expect(getGlobalMode).not.toHaveBeenCalledWith("foreign-session");
	await runtime.dispose();
});
