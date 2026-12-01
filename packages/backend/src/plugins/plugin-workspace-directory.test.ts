import { mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PluginRuntimeContext } from "@gyoungwe/plugin-api/runtime";
import { afterEach, beforeEach, expect, it } from "vitest";
import { type PluginFileCall, PluginFileCapabilities } from "./file-capabilities";
import { attachProcessNative, type ProcessNativeHost } from "./process-native-attachment";
import { getPluginSessionCaller } from "./session-caller";

// T685: a session opened at /tmp/… while grants are registered as /private/tmp/…. The plugin-api contract keeps
// workspaceDirectory as opened; plugins compare `roots.describe` paths with it lexically, so describe speaks the
// session's spelling. Authorization (`roots.resolve`) still compares realpaths.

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

/** A caller of a session opened at `workspaceDirectory`, as the host builds it (the path is kept as opened). */
const sessionCall = (workspaceDirectory: string): PluginFileCall => ({
	scope: { kind: "session", workspaceId: "w", workspaceDirectory, sessionId: "s" },
	signal: new AbortController().signal,
	bootstrap: false,
});

/** Grants registered by realpath: the project, a sub-folder, and a directory outside the alias prefix. */
async function granted() {
	const papers = join(dirs.real, "papers");
	const outside = await realpath(await mkdtemp(join(tmpdir(), "drone-plugin-cwd-outside-")));
	await mkdir(papers);
	const cache = join(dirs.base, "cache");
	await mkdir(cache);
	const grant = (handle: string, path: string) => ({
		handle,
		path,
		kind: "files" as const,
		scope: { kind: "application" as const },
	});
	const ports = await PluginFileCapabilities.create(
		[grant("project", dirs.alias), grant("papers", papers), grant("outside", outside)],
		cache,
	);
	return { ports, outside, cleanup: () => rm(outside, { recursive: true, force: true }) };
}

it("keeps the session directory as opened (plugin-api contract), alias included", () => {
	const entry = {
		cwd: dirs.alias,
		readOnly: false,
		session: { sessionId: "s", settingsManager: { isProjectTrusted: () => true } },
	};
	const registry = { get: () => entry, signalFor: () => new AbortController().signal } as never;
	expect(getPluginSessionCaller(registry, "s")?.scope.workspaceDirectory).toBe(dirs.alias);
});

it("describes granted roots in the calling session's spelling so lexical containment works", async () => {
	const { ports, outside, cleanup } = await granted();
	try {
		const paths = async (workspace: string) =>
			Object.fromEntries((await ports.describeRoots(sessionCall(workspace))).map((r) => [r.handle, r.path]));
		// Opened through the alias: roots under the alias prefix read as the alias; others stay canonical.
		const viaAlias = await paths(join(dirs.alias, "papers"));
		expect(viaAlias).toEqual({ project: dirs.alias, papers: join(dirs.alias, "papers"), outside });
		expect(join(dirs.alias, "papers", "p7.pdf").startsWith(`${viaAlias.papers}/`)).toBe(true);
		// Opened by its real path: unchanged.
		expect(await paths(dirs.real)).toEqual({
			project: dirs.real,
			papers: join(dirs.real, "papers"),
			outside,
		});
		// Either spelling still resolves to the same grant; describe never widens what resolve accepts.
		for (const path of [join(dirs.alias, "papers"), join(dirs.real, "papers")])
			expect(await ports.resolveRoot({ path, kind: "files" }, sessionCall(dirs.alias))).toEqual({
				handle: "papers",
			});
		await expect(
			ports.resolveRoot({ path: join(dirs.alias, "papers", "sub"), kind: "files" }, sessionCall(dirs.alias)),
		).rejects.toThrow("Plugin root path was not granted");
	} finally {
		await cleanup();
	}
});

it("sends native tool calls the session directory as opened, in context cwd and scope", async () => {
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
	expect(call?.payload.context).toEqual({ cwd: dirs.alias, sessionId: "s" });
	expect(call?.context?.scope).toMatchObject({ kind: "session", workspaceDirectory: dirs.alias });
});
