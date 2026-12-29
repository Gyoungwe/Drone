import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
	createEventBus,
	DefaultResourceLoader,
	type ExtensionAPI,
	SettingsManager,
	type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { afterEach, expect, it } from "vitest";
import { AGENTS_DIRS_EVENT, HARNESS_AGENTS_DIR } from "./bots/agents-dir.ts";
import droneHarness from "./extension.ts";
import droneHarnessReadOnly from "./index.readonly.ts";
import { SLIDE_EDIT_TOOL, SLIDE_INSPECT_TOOL } from "./slides/index.ts";

const tempDirs: string[] = [];
afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeWrappedBus(bus: ReturnType<typeof createEventBus>) {
	return {
		emit: (channel: string, data: unknown) => bus.emit(channel, data),
		on: (channel: string, handler: (data: unknown) => void) => bus.on(channel, handler),
	};
}

function makeRecordingPi(bus: ReturnType<typeof createEventBus>, wrapEvents = false) {
	const tools: ToolDefinition[] = [];
	const commands: string[] = [];
	const hooks = new Map<string, number>();
	const events = wrapEvents ? makeWrappedBus(bus) : bus;
	const pi = {
		events,
		on(event: string) {
			hooks.set(event, (hooks.get(event) ?? 0) + 1);
			return () => undefined;
		},
		registerTool(def: ToolDefinition) {
			tools.push(def);
		},
		registerCommand(name: string) {
			commands.push(name);
		},
		registerMessageRenderer: () => undefined,
		appendEntry: () => undefined,
		getAllTools: () => [],
		getActiveTools: () => [],
		setActiveTools: () => undefined,
		sendMessage: () => undefined,
	} as unknown as ExtensionAPI;
	return { pi, tools, commands, hooks };
}

it("registers slide_edit and slide_inspect once each with zero duplicate hooks across split wrapped APIs", () => {
	const bus = createEventBus();
	const main = makeRecordingPi(bus, true);
	const readonly = makeRecordingPi(bus, true);

	droneHarness(main.pi);
	droneHarnessReadOnly(readonly.pi);

	expect(main.tools.filter((t) => t.name === SLIDE_EDIT_TOOL)).toHaveLength(1);
	expect(main.tools.filter((t) => t.name === SLIDE_INSPECT_TOOL)).toHaveLength(0);
	expect(readonly.tools.filter((t) => t.name === SLIDE_INSPECT_TOOL)).toHaveLength(1);
	expect(readonly.tools.filter((t) => t.name === SLIDE_EDIT_TOOL)).toHaveLength(0);

	// Permission guard hooks and /mode command attach once on main and 0 times on readonly peer.
	expect(main.commands.filter((c) => c === "mode")).toHaveLength(1);
	expect(readonly.commands).toEqual([]);
	expect(readonly.hooks.get("tool_call") ?? 0).toBe(0);
	expect(readonly.hooks.get("session_start") ?? 0).toBe(0);

	// Agents dir replies exactly once on the shared bus.
	const replies: Array<{ dirs: string[] }> = [];
	bus.emit(AGENTS_DIRS_EVENT, { v: 1, reply: (r: { dirs: string[] }) => replies.push(r) });
	expect(replies).toHaveLength(1);
	expect(replies[0]?.dirs).toEqual([HARNESS_AGENTS_DIR]);
});

it("activates permissions and agents-dir when readonly entry loads standalone (bot session)", () => {
	const bus = createEventBus();
	const readonly = makeRecordingPi(bus, true);

	droneHarnessReadOnly(readonly.pi);

	expect(readonly.tools.map((t) => t.name)).toEqual([SLIDE_INSPECT_TOOL]);
	expect(readonly.commands).toEqual([]);
	expect(readonly.hooks.get("tool_call")).toBe(1);
	expect(readonly.hooks.get("session_start")).toBe(1);

	const replies: Array<{ dirs: string[] }> = [];
	bus.emit(AGENTS_DIRS_EVENT, { v: 1, reply: (r: { dirs: string[] }) => replies.push(r) });
	expect(replies).toHaveLength(1);
});

it("loads all package.json pi.extensions through real Pi DefaultResourceLoader with zero errors", async () => {
	const root = mkdtempSync(join(tmpdir(), "drone-harness-real-pi-"));
	tempDirs.push(root);
	const cwd = join(root, "project");
	const agentDir = join(root, "agent");
	mkdirSync(cwd, { recursive: true });
	mkdirSync(agentDir, { recursive: true });

	const eventBus = createEventBus();
	const mainEntry = resolve(import.meta.dirname, "index.ts");
	const readonlyEntry = resolve(import.meta.dirname, "index.readonly.ts");
	const settingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted: false });
	const loader = new DefaultResourceLoader({
		cwd,
		agentDir,
		settingsManager,
		eventBus,
		noExtensions: true,
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		additionalExtensionPaths: [mainEntry, readonlyEntry],
	});
	await loader.reload();

	const extResult = loader.getExtensions();
	expect(extResult.errors).toEqual([]);

	const slideInspectOwners = extResult.extensions.filter((e) => e.tools.has(SLIDE_INSPECT_TOOL));
	const slideEditOwners = extResult.extensions.filter((e) => e.tools.has(SLIDE_EDIT_TOOL));
	expect(slideInspectOwners).toHaveLength(1);
	expect(slideInspectOwners[0]?.path).toContain("index.readonly.ts");
	expect(slideEditOwners).toHaveLength(1);
	expect(slideEditOwners[0]?.path).toContain("index.ts");

	const readonlyExt = extResult.extensions.find((e) => e.path.includes("index.readonly.ts"));
	expect(readonlyExt?.handlers.get("tool_call") ?? []).toHaveLength(0);
	expect(readonlyExt?.commands.size ?? 0).toBe(0);

	const replies: Array<{ dirs: string[] }> = [];
	eventBus.emit(AGENTS_DIRS_EVENT, { v: 1, reply: (r: { dirs: string[] }) => replies.push(r) });
	expect(replies).toHaveLength(1);
});

it("handles reverse load order (readonly before main) and ignores forged takeover messages", async () => {
	const bus = createEventBus();
	const readonlyHandlers: Array<(ev: unknown, ctx: unknown) => unknown> = [];
	const readonly = {
		events: makeWrappedBus(bus),
		on(event: string, fn: (ev: unknown, ctx: unknown) => unknown) {
			if (event === "tool_call") readonlyHandlers.push(fn);
			return () => undefined;
		},
		registerTool: () => undefined,
		registerCommand: () => undefined,
		registerMessageRenderer: () => undefined,
		appendEntry: () => undefined,
		getAllTools: () => [],
		getActiveTools: () => [],
		setActiveTools: () => undefined,
		sendMessage: () => undefined,
	} as unknown as ExtensionAPI;
	const main = makeRecordingPi(bus, true);

	droneHarnessReadOnly(readonly);
	expect(readonlyHandlers).toHaveLength(1);

	// Forged bus message without a trusted token must NOT disable readonly guard.
	bus.emit("@gyoungwe/drone-harness:perm-guard/v1", { mainActive: {} });
	// Now load main after readonly: main takes over /mode and readonly yields.
	droneHarness(main.pi);
	expect(main.commands.filter((c) => c === "mode")).toHaveLength(1);
	const readonlyRes = await readonlyHandlers[0]?.({ type: "tool_call", toolName: "bash", input: {} }, {});
	expect(readonlyRes).toBeUndefined();

	// Same pi instance reverse order also registers /mode once.
	const sameBus = createEventBus();
	const shared = makeRecordingPi(sameBus, false);
	droneHarnessReadOnly(shared.pi);
	droneHarness(shared.pi);
	expect(shared.commands.filter((c) => c === "mode")).toHaveLength(1);
});
