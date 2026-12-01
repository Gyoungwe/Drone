import { mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PluginRuntimeContext } from "@gyoungwe/plugin-api/runtime";
import { afterEach, beforeEach, expect, it } from "vitest";
import { attachProcessNative, type ProcessNativeHost } from "./process-native-attachment";
import { getPluginSessionCaller, pluginWorkspaceDirectory } from "./session-caller";

// T685: a session opened at /tmp/… while the host registers grants as /private/tmp/… — plugins compare
// `roots.describe` paths with the session directory lexically, so the host hands plugins the realpath.

/** Per-test temp directory with `project/` and `alias -> project` (reassigned in beforeEach). */
const dirs = { base: "", real: "", alias: "" };

beforeEach(async () => {
	dirs.base = await realpath(await mkdtemp(join(tmpdir(), "drone-plugin-cwd-")));
	dirs.real = join(dirs.base, "project");
	dirs.alias = join(dirs.base, "alias");
	await mkdir(dirs.real);
	await symlink(dirs.real, dirs.alias, "dir");
});

afterEach(async () => {
	await rm(dirs.base, { recursive: true, force: true });
});

it("canonicalizes the workspace directory and keeps a missing one as given", () => {
	expect(pluginWorkspaceDirectory(dirs.alias)).toBe(dirs.real);
	expect(pluginWorkspaceDirectory(dirs.real)).toBe(dirs.real);
	expect(pluginWorkspaceDirectory(join(dirs.base, "gone"))).toBe(join(dirs.base, "gone"));
});

it("gives plugin capability callers the realpath of a session opened through an alias", () => {
	const entry = {
		cwd: dirs.alias,
		readOnly: false,
		session: { sessionId: "s", settingsManager: { isProjectTrusted: () => true } },
	};
	const registry = { get: () => entry, signalFor: () => new AbortController().signal } as never;
	expect(getPluginSessionCaller(registry, "s")?.scope.workspaceDirectory).toBe(dirs.real);
});

it("sends native tool calls the realpath as both context cwd and scope workspace", async () => {
	const requests: Array<{ type: string; payload: Record<string, unknown>; context?: PluginRuntimeContext }> =
		[];
	const host: ProcessNativeHost = {
		context: {
			signal: new AbortController().signal,
			capabilities: {
				async call() {
					throw new Error("Unexpected capability call");
				},
			},
		},
		nativeDisposers: new Set(),
		async request(type, payload, _signal, context) {
			requests.push({ type, payload, context });
			if (type === "native_attach")
				return {
					commands: [],
					tools: [{ name: "probe", label: "Probe", description: "probe", parameters: {} }],
					effects: { probe: "read" },
					commandEffects: {},
					eventEffects: {},
					nativeOperations: {},
					events: [],
				};
			return { value: { content: [] }, references: {} };
		},
	};
	const session = await attachProcessNative(host);
	const tools: Array<{ execute: (...args: unknown[]) => Promise<unknown> }> = [];
	await session.extension({ registerTool: (tool: never) => tools.push(tool), on: () => undefined } as never);
	const ctx = { cwd: dirs.alias, sessionManager: { getSessionId: () => "s" } };
	await tools[0]?.execute("call-1", {}, undefined, undefined, ctx);
	const call = requests.find((request) => request.type === "native_call");
	expect(call?.payload.context).toEqual({ cwd: dirs.real, sessionId: "s" });
	expect(call?.context?.scope).toMatchObject({ kind: "session", workspaceDirectory: dirs.real });
});
