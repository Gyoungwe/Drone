// @vitest-environment node
// T695: the research suite bundles pi-core, whose managed task runtime reads the host capability
// checkpoint (session.capabilities) on every user message and records agent decisions through
// session.decision.record. The desktop composition root picks session handlers one by one; a
// missing pick surfaces as "Plugin capability is not registered" and the task never starts.
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type PluginRuntimeSource, StorageRegistry } from "@drone/backend";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DesktopRuntimeBridgeOptions } from "./runtime-bridge";

const desktop = vi.hoisted(() => ({ bridgeOptions: undefined as DesktopRuntimeBridgeOptions | undefined }));
vi.mock("electron", () => ({
	app: { getPath: () => tmpdir() },
	BrowserWindow: { fromWebContents: () => ({}) },
	dialog: { showMessageBox: vi.fn() },
	webContents: { fromId: () => ({ isDestroyed: () => false, send: () => undefined }) },
}));
vi.mock("./runtime-bridge", () => ({
	DesktopRuntimeBridge: class {
		constructor(options: unknown) {
			desktop.bridgeOptions = options as DesktopRuntimeBridgeOptions;
		}
	},
}));

import { createDesktopRuntime } from "./runtime-host";

/** The session capabilities pi-core's managed ports call (plugins pi-core managed-ports.ts). */
const managedSessionCalls = [
	"session.capabilities",
	"session.decision.record",
	"session.inspect",
	"session.notify",
	"session.records.read",
	"session.tools",
] as const;

const owner = { id: 1, isDestroyed: () => false };
/** Same shape as research-suite: one package whose native entrypoint is the bundled pi-core. */
const suite: PluginRuntimeSource = {
	pluginId: "@gyoungwe/research-suite",
	packageRoot: tmpdir(),
	entrypoint: join(tmpdir(), "node_modules/@gyoungwe/pi-core/dist/desktop-runtime.mjs"),
	nativeEntrypoint: join(tmpdir(), "node_modules/@gyoungwe/pi-core/dist/native.mjs"),
	requestsTaskGrant: true,
};

function sessionHandler(result: unknown) {
	return {
		effect: "read" as const,
		inputSchema: { type: "null" },
		resultSchema: {},
		execute: vi.fn(async () => result),
	};
}

async function composedHandlers() {
	const supplied = Object.fromEntries(managedSessionCalls.map((name) => [name, sessionHandler([name])]));
	const storage = new StorageRegistry();
	createDesktopRuntime(
		{ builtinPackages: new Map() } as never,
		tmpdir(),
		{
			getPluginCallerContext: () => undefined,
			getStorageRegistry: () => storage,
			getPluginSessionCapabilities: () => supplied,
			getPluginSourceCapabilities: () => ({}),
			getPluginHostEvents: () => undefined,
			getTaskGrants: () => ({ bindSourceValidator: vi.fn() }),
			getPluginWorkspaceCapabilities: () => ({}),
		} as never,
		() => ({ ownerId: owner.id, send: () => false, resolved: () => undefined }),
	);
	const provider = desktop.bridgeOptions?.capabilities?.(suite, owner);
	if (typeof provider !== "function") throw new Error("Expected an activation-scoped capability provider");
	const options = await provider({
		pluginId: suite.pluginId,
		applicationId: "app",
		signal: new AbortController().signal,
		events: { changed: () => undefined },
	});
	return { supplied, handlers: options.handlers };
}

describe("desktop session capabilities for the research suite's bundled pi-core", () => {
	afterEach(() => {
		desktop.bridgeOptions = undefined;
	});

	it("registers every session capability the managed task runtime calls", async () => {
		const { supplied, handlers } = await composedHandlers();
		for (const name of managedSessionCalls) expect(handlers[name], name).toBe(supplied[name]);
	});

	it("serves the host capability checkpoint a first message reads before starting a task", async () => {
		const { handlers } = await composedHandlers();
		const read = handlers["session.capabilities"];
		if (!read) throw new Error("Plugin capability is not registered: session.capabilities");
		expect(await read.execute(null, {} as never)).toEqual(["session.capabilities"]);
	});
});
