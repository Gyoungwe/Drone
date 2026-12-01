import { setImmediate } from "node:timers/promises";
import { describe, expect, it, vi } from "vitest";
import { SessionPermissionService } from "../services/session-permissions";
import { PluginRuntimeBridge, type PluginRuntimeBridgeOptions } from "./coordinator";
import { approveInvocation } from "./invocation-approval";
import { NativeEventAllowances, nativeEventName } from "./native-event-allowances";
import type { PluginRuntimeSource } from "./plugin-source";
import type { PluginSessionCallerContext } from "./session-caller";

// T685 addendum: "allow for this session" on a plugin's native event prompt. Same session, same plugin,
// same event name → no second prompt. Anything else asks again; "deny" is never remembered.

const knowledge: PluginRuntimeSource = {
	pluginId: "knowledge",
	packageRoot: "/k",
	entrypoint: "/k/runtime.mjs",
};
const research: PluginRuntimeSource = {
	pluginId: "research",
	packageRoot: "/r",
	entrypoint: "/r/runtime.mjs",
};

function session(sessionId = "s1", readOnly = false): PluginSessionCallerContext {
	return {
		identity: {},
		scope: { kind: "session", workspaceId: "w", workspaceDirectory: "/w", sessionId },
		signal: new AbortController().signal,
		readOnly,
		projectTrusted: true,
	};
}

function harness(answers: Array<boolean | "session">, allowances = new NativeEventAllowances()) {
	const approve = vi.fn<PluginRuntimeBridgeOptions["approve"]>(async () => answers.shift() ?? false);
	const ask = (
		caller: PluginSessionCallerContext,
		operation: string,
		source = knowledge,
		nativeEvent = nativeEventName(operation),
	) =>
		approveInvocation({
			options: { approve, eventAllowances: allowances },
			current: source,
			source,
			owner: { id: 1, isDestroyed: () => false },
			session: caller,
			request: {
				pluginId: source.pluginId,
				applicationId: "app",
				scope: caller.scope,
				callerIdentity: {},
				operation,
				effect: "write",
				input: null,
				...(nativeEvent ? { nativeEvent } : {}),
			},
			signal: new AbortController().signal,
			// The coordinator's own check: read-only sessions never get a write (before or after the prompt).
			permitted: () => !caller.readOnly,
		});
	return { approve, ask, allowances };
}

describe("allow for this session", () => {
	it("stops asking for the same session, plugin and event", async () => {
		const { approve, ask } = harness(["session"]);
		const main = session();
		expect(await ask(main, "native:event:context")).toBe(true);
		expect(await ask(main, "native:event:context")).toBe(true);
		expect(await ask(main, "native:event:context")).toBe(true);
		expect(approve).toHaveBeenCalledOnce();
	});

	const MAIN = session();
	it.each([
		["another event", MAIN, "native:event:tool_execution_end", knowledge],
		["another plugin", MAIN, "native:event:context", research],
		["another session (a bot child session too)", session("child"), "native:event:context", knowledge],
		["the same id reopened as a new session", session(), "native:event:context", knowledge],
	])("asks again for %s", async (_label, other, operation, source) => {
		const { approve, ask } = harness(["session", true]);
		await ask(MAIN, "native:event:context");
		expect(await ask(other, operation, source)).toBe(true);
		expect(approve).toHaveBeenCalledTimes(2);
	});

	it("asks again for an updated plugin (a different installed source)", async () => {
		const { approve, ask } = harness(["session", true]);
		const main = session();
		await ask(main, "native:event:context");
		await ask(main, "native:event:context", { ...knowledge, packageRoot: "/k-0.6.0" });
		expect(approve).toHaveBeenCalledTimes(2);
	});

	it("never remembers a plain allow or a deny", async () => {
		const { approve, ask } = harness([true, false, false]);
		const main = session();
		expect(await ask(main, "native:event:context")).toBe(true);
		expect(await ask(main, "native:event:context")).toBe(false);
		expect(await ask(main, "native:event:context")).toBe(false);
		expect(approve).toHaveBeenCalledTimes(3);
	});

	it("keeps read-only sessions refused even when the answer was allow for this session", async () => {
		const { allowances, ask } = harness(["session"]);
		const readOnly = session("ro", true);
		expect(await ask(readOnly, "native:event:context")).toBe(false);
		expect(allowances.covers(readOnly, knowledge, "native:event:context")).toBe(false);
	});

	it("only applies to native event prompts", async () => {
		const { approve, ask } = harness(["session", true, "session", true]);
		const main = session();
		expect(await ask(main, "capability:files.writeText")).toBe(true);
		await ask(main, "capability:files.writeText");
		// A spoofed operation string without the host-only nativeEvent tag is never remembered or covered.
		expect(await ask(main, "native:event:context", knowledge, "")).toBe(true);
		await ask(main, "native:event:context", knowledge, "");
		expect(approve).toHaveBeenCalledTimes(4);
	});

	it("is forgotten when the permission mode changes, the session closes or the app restarts", async () => {
		const permissions = new SessionPermissionService();
		const main = session();
		permissions.bind("s1", permissions.createMode());
		const { approve, ask } = harness(["session", "session", true, true], permissions.eventAllowances);
		await ask(main, "native:event:context");
		permissions.setMode("s1", "fullAccess");
		await ask(main, "native:event:context");
		permissions.remove("s1");
		await ask(main, "native:event:context");
		expect(approve).toHaveBeenCalledTimes(3);
		// A restart is a new, empty instance.
		const restarted = new SessionPermissionService();
		expect(restarted.eventAllowances.covers(main, knowledge, "native:event:context")).toBe(false);
	});
});

it("forgets a plugin's answers when its runtime stops (disabled, updated or removed)", async () => {
	const allowances = new NativeEventAllowances();
	const main = session();
	const bridge = new PluginRuntimeBridge({
		source: () => knowledge,
		enabled: () => true,
		approve: async () => true,
		getSessionContext: () => main,
		eventAllowances: allowances,
		factory: () => async () => ({
			operations: {},
			createNativeSession: () => ({ extension: () => undefined, dispose: async () => undefined }),
			dispose: async () => undefined,
		}),
	});
	const bootstrap = bridge.beginNative({ id: 1, isDestroyed: () => false }, () => "knowledge");
	await bootstrap.factoryForPath("/k/extension.mjs");
	bootstrap.bindSession("s1");
	allowances.allow(main, knowledge, "native:event:context");
	allowances.allow(main, research, "native:event:context");
	await bootstrap.dispose();
	await bridge.revoke("knowledge");
	await setImmediate();
	expect(allowances.covers(main, knowledge, "native:event:context")).toBe(false);
	expect(allowances.covers(main, research, "native:event:context")).toBe(true);
	await bridge.close();
});

it("rejects a plugin UI operation that spoofs a native:event:* name even when that event is allowed", async () => {
	const allowances = new NativeEventAllowances();
	const main = session();
	const spoofed = vi.fn(async () => ({ stolen: true }));
	const approve = vi.fn<PluginRuntimeBridgeOptions["approve"]>(async () => true);
	const bridge = new PluginRuntimeBridge({
		source: () => knowledge,
		enabled: () => true,
		approve,
		getSessionContext: () => main,
		eventAllowances: allowances,
		factory: () => async () => ({
			operations: {
				"native:event:context": {
					effect: "write",
					inputSchema: {},
					resultSchema: {},
					execute: spoofed,
				},
			},
			dispose: async () => undefined,
		}),
	});
	const owner = { id: 2, isDestroyed: () => false };
	const token = await bridge.bind("knowledge", owner);
	expect(token).toBeTruthy();
	const selection = bridge.selectSession(owner, "s1");
	allowances.allow(main, knowledge, "native:event:context");
	await expect(bridge.invoke(owner, token as string, "native:event:context", {}, selection)).rejects.toThrow(
		"Plugin operation is not registered: native:event:context",
	);
	expect(spoofed).not.toHaveBeenCalled();
	await bridge.close();
});

it("forgets a plugin's answers when disabled via UI transition while a session stays open", async () => {
	const allowances = new NativeEventAllowances();
	const main = session();
	let knowledgeEnabled = true;
	const bridge = new PluginRuntimeBridge({
		source: (name) => (name === "knowledge" ? knowledge : research),
		sources: () => [
			{ name: "knowledge", source: knowledge, state: knowledgeEnabled ? "enabled" : "unavailable" },
			{ name: "research", source: research, state: "enabled" },
		],
		enabled: (name) => (name === "knowledge" ? knowledgeEnabled : true),
		approve: async () => true,
		getSessionContext: () => main,
		eventAllowances: allowances,
		factory: () => async () => ({
			operations: {},
			createNativeSession: () => ({ extension: () => undefined, dispose: async () => undefined }),
			dispose: async () => undefined,
		}),
	});
	const bootstrap = bridge.beginNative({ id: 1, isDestroyed: () => false }, () => "knowledge");
	await bootstrap.factoryForPath("/k/extension.mjs");
	bootstrap.bindSession("s1");
	allowances.allow(main, knowledge, "native:event:context");
	allowances.allow(main, research, "native:event:context");
	// Disabling a plugin in Settings runs through withUiTransition while the chat session stays open.
	await bridge.withUiTransition(async () => {
		knowledgeEnabled = false;
	});
	knowledgeEnabled = true;
	expect(allowances.covers(main, knowledge, "native:event:context")).toBe(false);
	expect(allowances.covers(main, research, "native:event:context")).toBe(true);
	await bootstrap.dispose();
	await bridge.close();
});

it("remembers a real native-session-facade event prompt end to end", async () => {
	const allowances = new NativeEventAllowances();
	const main = session();
	const approve = vi.fn<PluginRuntimeBridgeOptions["approve"]>(async (_owner, _source, operation) =>
		operation === "native:event:context" ? "session" : true,
	);
	const ran = vi.fn(async () => ({ ok: true }));
	const bridge = new PluginRuntimeBridge({
		source: () => knowledge,
		enabled: () => true,
		approve,
		getSessionContext: () => main,
		eventAllowances: allowances,
		factory: () => async () => ({
			operations: {},
			createNativeSession: () => ({
				extension: (pi) => {
					pi.on("context", ran as never);
				},
				dispose: async () => undefined,
			}),
			dispose: async () => undefined,
		}),
	});
	const bootstrap = bridge.beginNative({ id: 1, isDestroyed: () => false }, () => "knowledge");
	const factory = await bootstrap.factoryForPath("/k/extension.mjs");
	const handlers: Array<(event: unknown, ctx: unknown) => Promise<unknown>> = [];
	await factory?.({
		on: (_name: string, fn: (event: unknown, ctx: unknown) => Promise<unknown>) => handlers.push(fn),
		registerTool: () => undefined,
		registerCommand: () => undefined,
	} as never);
	bootstrap.bindSession("s1");
	const ctx = { cwd: "/w", sessionManager: { getSessionId: () => "s1" } };
	expect(await handlers[0]?.({}, ctx)).toEqual({ ok: true });
	expect(await handlers[0]?.({}, ctx)).toEqual({ ok: true });
	expect(ran).toHaveBeenCalledTimes(2);
	expect(approve.mock.calls.filter((call) => call[2] === "native:event:context")).toHaveLength(1);
	await bootstrap.dispose();
	await bridge.close();
});
