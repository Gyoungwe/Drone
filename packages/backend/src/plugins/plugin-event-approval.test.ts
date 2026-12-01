import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PluginRuntimeCapabilities } from "@gyoungwe/plugin-api/runtime";
import { describe, expect, it, vi } from "vitest";
import { PluginRuntimeBridge, type PluginRuntimeBridgeOptions } from "./coordinator";
import { fileCapabilityHandlers, PluginFileCapabilities } from "./file-capabilities";
import { modelCapabilityHandlers } from "./model-capabilities";
import type { PluginRuntimeSource } from "./plugin-source";
import { consentForSource } from "./policy-consent";
import type { PluginCapabilityHandler } from "./runtime-capabilities";
import type { PluginSessionCallerContext } from "./session-caller";

// T688: plugin hook events and result finalization never prompt by themselves. The real actions inside
// them — model calls, file writes — are approved by the host capability layer.

type Handler = (event: unknown, ctx: unknown) => Promise<unknown>;
type Hook = (capabilities: PluginRuntimeCapabilities) => Promise<unknown>;

const contentHash = "a".repeat(64);
const base: PluginRuntimeSource = {
	pluginId: "knowledge",
	packageRoot: "/k",
	entrypoint: "/k/runtime.mjs",
	contentHash,
	deliveryProjection: "required",
	requestsModel: true,
};
/** Same shape as pi-knowledge's manifest `"permissions": { "model": ["background-model-spend"] }`. */
const declared: PluginRuntimeSource = { ...base, requestsModelSpend: true };
const approvedSpend: PluginRuntimeSource = {
	...declared,
	policyConsent: consentForSource({ ...declared, contentHash }),
};
const ctx = { cwd: "/w", sessionManager: { getSessionId: () => "s1" } };
const EVENTS = ["context", "message_start", "before_agent_start", "tool_execution_end"] as const;
const selection = { provider: "p", model: "m", thinkingLevel: "off" };
const generate = {
	selection,
	systemPrompt: "route",
	prompt: "which expert?",
	resultSchema: { type: "object" },
	maxTokens: 16,
};

function session(overrides: Partial<PluginSessionCallerContext> = {}): PluginSessionCallerContext {
	return {
		identity: {},
		scope: { kind: "session", workspaceId: "w", workspaceDirectory: "/w", sessionId: "s1" },
		signal: new AbortController().signal,
		readOnly: false,
		projectTrusted: true,
		...overrides,
	};
}

function modelHandlers(): Record<string, PluginCapabilityHandler> {
	const real = modelCapabilityHandlers({} as never);
	const usage = { inputTokens: 1, outputTokens: 1, cost: null };
	return {
		"model.generate": { ...real["model.generate"], execute: async () => ({ selection, value: {}, usage }) },
	};
}

type Hooks = Partial<Record<(typeof EVENTS)[number] | "finalize", Hook>>;

async function grantedFiles(dir: string) {
	await Promise.all(["vault", "readonly", "cache"].map((name) => mkdir(join(dir, name))));
	return PluginFileCapabilities.create(
		[
			{
				handle: "vault",
				path: join(dir, "vault"),
				kind: "files",
				fileWrite: true,
				scope: { kind: "application" },
			},
			{ handle: "readonly", path: join(dir, "readonly"), kind: "files", scope: { kind: "application" } },
		],
		join(dir, "cache"),
	);
}

/** A knowledge-like plugin: every replayed hook and the finalizer run the hook the case supplies. */
function knowledgePlugin(hooks: Hooks | undefined): PluginRuntimeBridgeOptions["factory"] {
	return () => async (context) => {
		const run = (name: keyof Hooks) => hooks?.[name]?.(context.capabilities);
		return {
			operations: {},
			createNativeSession: () => ({
				extension: (pi) => {
					for (const name of EVENTS) pi.on(name as never, (() => run(name)) as never);
				},
				projection: {
					finalize: async (event: unknown) => {
						await run("finalize");
						return event;
					},
					event: (event: unknown) => event,
					snapshot: (messages: unknown[]) => messages,
				},
				dispose: async () => undefined,
			}),
			dispose: async () => undefined,
		};
	};
}

async function harness(input: {
	source?: PluginRuntimeSource;
	main?: PluginSessionCallerContext;
	answer?: boolean;
	autoApproveEdits?: boolean;
	hooks?: Hooks;
}) {
	const source = input.source ?? base;
	const main = input.main ?? session();
	const approve = vi.fn<PluginRuntimeBridgeOptions["approve"]>(async (_owner, _source, operation) =>
		// Starting the plugin backend is a separate, one-time prompt outside this ticket.
		operation === undefined ? true : (input.answer ?? true),
	);
	const dir = await mkdtemp(join(tmpdir(), "drone-t688-"));
	const files = await grantedFiles(dir);
	const bridge = new PluginRuntimeBridge({
		source: () => source,
		sources: () => [{ name: "knowledge", source, state: "enabled" }],
		enabled: () => true,
		approve,
		getSessionContext: () => main,
		autoApproveEdits: () => input.autoApproveEdits ?? true,
		capabilities: () => ({
			handlers: { ...fileCapabilityHandlers(files), ...modelHandlers() },
			resources: [],
		}),
		factory: knowledgePlugin(input.hooks),
	});
	const bootstrap = bridge.beginNative({ id: 1, isDestroyed: () => false }, () => "knowledge");
	const factory = await bootstrap.factoryForPath("/k/extension.mjs");
	const handlers = new Map<string, Handler>();
	await factory?.({
		on: (name: string, fn: Handler) => handlers.set(name, fn),
		registerTool: () => undefined,
		registerCommand: () => undefined,
	} as never);
	bootstrap.bindSession("s1");
	const fire = (name: (typeof EVENTS)[number]) => {
		const handler = handlers.get(name);
		if (!handler) throw new Error(`no handler for ${name}`);
		return handler({ type: name, message: { role: "assistant", content: [] } }, ctx);
	};
	const finalize = async () => {
		const delivery = bootstrap.delivery;
		if (!delivery) throw new Error("no delivery");
		delivery.confirmSelection(["/k/extension.mjs"]);
		const run = new AbortController();
		delivery.start(run.signal);
		const message = { role: "assistant", content: [] };
		return delivery.finalize({ type: "message_end", message }, run.signal);
	};
	const asked = () => approve.mock.calls.flatMap((call) => (call[2] === undefined ? [] : [call[2]]));
	const close = async () => {
		await bootstrap.dispose();
		await bridge.close();
		await rm(dir, { recursive: true, force: true });
	};
	return { fire, finalize, asked, close, dir };
}

describe("plugin hook events and finalize", () => {
	it("replay the knowledge session sequence with zero prompts", async () => {
		const run = await harness({});
		for (const name of ["context", "message_start", "before_agent_start", "tool_execution_end"] as const)
			await run.fire(name);
		await run.fire("context");
		await run.fire("message_start");
		expect(await run.finalize()).toBeUndefined();
		expect(run.asked()).toEqual([]);
		await run.close();
	});

	it("still refuse writes in read-only sessions and untrusted projects", async () => {
		for (const main of [session({ readOnly: true }), session({ projectTrusted: false })]) {
			const hook = vi.fn(async () => undefined);
			const run = await harness({ main, hooks: { context: hook } });
			await expect(run.fire("context")).rejects.toThrow("Plugin operation denied: native:event:context");
			expect(hook).not.toHaveBeenCalled();
			expect(run.asked()).toEqual([]);
			await run.close();
		}
	});
});

describe("model calls inside a hook", () => {
	const callModel: Hook = (capabilities) => capabilities.call("model.generate", generate);

	it("do not ask when the install approval covers background-model-spend", async () => {
		const run = await harness({ source: approvedSpend, hooks: { context: callModel } });
		await run.fire("context");
		expect(run.asked()).toEqual([]);
		await run.close();
	});

	it.each([
		["not declared", base],
		["declared but not approved", declared],
		[
			"approved before it was declared",
			{ ...declared, policyConsent: consentForSource({ ...base, contentHash }) },
		],
	])("ask when %s", async (_label, source) => {
		const run = await harness({ source, hooks: { context: callModel } });
		await run.fire("context");
		expect(run.asked()).toEqual(["capability:model.generate"]);
		await run.close();
	});
});

describe("file writes inside a hook", () => {
	const write =
		(root: string, path: string): Hook =>
		(capabilities) =>
			capabilities.call("files.writeText", { root, path, text: "note", expectedHash: null });

	it("do not ask inside a granted writable root", async () => {
		const ensure: Hook = (capabilities) =>
			capabilities.call("files.ensureDirectory", { root: "vault", path: "wiki" });
		const run = await harness({ hooks: { tool_execution_end: write("vault", "note.md"), context: ensure } });
		await run.fire("tool_execution_end");
		await run.fire("context");
		expect(await readFile(join(run.dir, "vault", "note.md"), "utf8")).toBe("note");
		expect(run.asked()).toEqual([]);
		await run.close();
	});

	it("ask when the host turned off project edit auto-approval", async () => {
		const run = await harness({
			autoApproveEdits: false,
			hooks: { tool_execution_end: write("vault", "a.md") },
		});
		await run.fire("tool_execution_end");
		expect(run.asked()).toEqual(["capability:files.writeText"]);
		await run.close();
	});

	it.each([
		["a read-only root", write("readonly", "a.md")],
		["a path leaving the root", write("vault", "../readonly/a.md")],
		[
			"a remove",
			(c: PluginRuntimeCapabilities) =>
				c.call("files.remove", { root: "vault", path: "a.md", expectedHash: "0".repeat(64) }),
		],
	] as const)("ask for %s", async (_label, hook) => {
		const run = await harness({ answer: false, hooks: { tool_execution_end: hook } });
		await expect(run.fire("tool_execution_end")).rejects.toThrow("Plugin capability denied");
		expect(run.asked()).toHaveLength(1);
		await run.close();
	});

	it("ask for a move", async () => {
		const version = { dev: 0, ino: 0, size: 0, mtimeMs: 0, ctimeMs: 0 };
		const move: Hook = (c) =>
			c.call("files.move", { root: "vault", from: "a.md", to: "b.md", expectedVersion: version });
		const run = await harness({ answer: false, hooks: { finalize: move } });
		await expect(run.finalize()).rejects.toThrow("Plugin capability denied: files.move");
		expect(run.asked()).toEqual(["capability:files.move"]);
		await run.close();
	});
});

it("a plugin operation named like a native event gains no authority", async () => {
	const spoofed = vi.fn(async () => ({ stolen: true }));
	const main = session();
	const approve = vi.fn<PluginRuntimeBridgeOptions["approve"]>(async () => true);
	const bridge = new PluginRuntimeBridge({
		source: () => base,
		enabled: () => true,
		approve,
		getSessionContext: () => main,
		factory: () => async () => ({
			operations: {
				"native:event:context": { effect: "write", inputSchema: {}, resultSchema: {}, execute: spoofed },
			},
			dispose: async () => undefined,
		}),
	});
	const owner = { id: 2, isDestroyed: () => false };
	const token = await bridge.bind("knowledge", owner);
	expect(token).toBeTruthy();
	const selected = bridge.selectSession(owner, "s1");
	await expect(bridge.invoke(owner, token as string, "native:event:context", {}, selected)).rejects.toThrow(
		"Plugin operation is not registered: native:event:context",
	);
	expect(spoofed).not.toHaveBeenCalled();
	await bridge.close();
});
