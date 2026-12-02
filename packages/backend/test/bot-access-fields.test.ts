import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BotMemoryAccess } from "@drone/shared";
import type { ExtensionAPI, ExtensionContext, ToolCallEvent } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import { childIndex, mainReadableLayers, sessionMemoryTools } from "../src/bots/bot-memory";
import type { BotMeta } from "../src/bots/definition";
import { parseBotFile } from "../src/bots/definition";
import { serializeDefinition } from "../src/bots/definition-file";
import { assertBotDispatchable } from "../src/bots/dispatch";
import { BotRuntime } from "../src/bots/runtime";
import { routineBots } from "../src/dispatch/host";
import { MemoryStore } from "../src/memory/store";
import { desktopLoaderOptions } from "../src/project/trust-loader";
import { canonicalProjectId } from "../src/project-id";
import { BotService } from "../src/services/bots";
import { makeMemoryReadTools } from "../src/session-engine/harness/memory-tools";
import type { ToolDefinition } from "../src/session-engine/sdk";
import { makeMemoryNoteTool } from "../src/tools/memory-note";
import { type MemoryToolHost, makeOwnedMemorySaveTool } from "../src/tools/memory-save";
import { botPermissionConfirm, makeChildPermissionGate } from "../src/tools/subagent/child-gate";

// Bot definition fields enabled / memoryAccess / permission: parsing, saving, and what each one enforces.

const roots: string[] = [];
const stores: MemoryStore[] = [];
afterEach(() => {
	for (const store of stores.splice(0)) store.close();
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function tempRoot(): string {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "drone-bot-access-")));
	roots.push(root);
	return root;
}

const file = (header: string) => `---\nid: helper\nname: helper\n${header}\n---\n\nHelp.`;
const SCHEDULE = 'schedule:\n  - name: daily\n    task: read news\n    frequency: daily\n    time: "09:00"';

describe("definition file fields", () => {
	it("parses enabled, a partial memoryAccess map and permission", () => {
		const parsed = parseBotFile(file("enabled: false\nmemoryAccess:\n  global: read\npermission: full"));
		expect(parsed.issues).toEqual([]);
		expect(parsed.fields).toMatchObject({
			enabled: false,
			memoryAccess: { global: "read", project: "readwrite" },
			permission: "full",
		});
		expect(parseBotFile(file("memoryAccess:\n  project: off")).fields?.memoryAccess).toEqual({
			global: "readwrite",
			project: "off",
		});
	});

	it.each([
		["enabled: maybe", "enabled"],
		["memoryAccess: off", "memoryAccess"],
		["memoryAccess:\n  global: write", "memoryAccess"],
		["memoryAccess:\n  team: read", "memoryAccess"],
		["permission: always", "permission"],
	])("reports %s as field-type", (header, field) => {
		const parsed = parseBotFile(file(header));
		expect(parsed.issues).toContainEqual(
			expect.objectContaining({ code: "field-type", params: expect.objectContaining({ field }) }),
		);
	});

	it("writes only non-default values and reads them back unchanged", () => {
		const base = { id: "helper", name: "helper", description: "", prompt: "Help.", tools: ["read"] };
		const plain = serializeDefinition({
			...base,
			enabled: true,
			memoryAccess: { global: "readwrite", project: "readwrite" },
			permission: "ask",
		});
		expect(plain).toBe(serializeDefinition(base));
		expect(plain).not.toMatch(/enabled|memoryAccess|permission/);
		const memoryAccess: BotMemoryAccess = { global: "off", project: "read" };
		const written = serializeDefinition({ ...base, enabled: false, memoryAccess, permission: "full" });
		expect(parseBotFile(written)).toMatchObject({
			issues: [],
			fields: { enabled: false, memoryAccess, permission: "full" },
		});
	});
});

function botSetup() {
	const root = tempRoot();
	const agentDir = join(root, "agent");
	mkdirSync(join(agentDir, "agents"), { recursive: true });
	const runtime = new BotRuntime({ agentDir: () => agentDir });
	return { agentDir, runtime, service: new BotService(runtime, fakeModels()) };
}

function fakeModels() {
	const empty = { hiddenModels: {}, subagentModels: {}, subagentThinking: {} };
	return {
		getSubagentModel: async () => undefined,
		setSubagentModel: async () => empty,
		getSubagentThinking: async () => undefined,
		setSubagentThinking: async () => empty,
	};
}

describe("saving and listing", () => {
	it("summaries carry the resolved values, defaults filled in", async () => {
		const { service } = botSetup();
		const plain = await service.save({ name: "plain", description: "", prompt: "p", tools: [] });
		expect(plain).toMatchObject({
			enabled: true,
			memoryAccess: { global: "readwrite", project: "readwrite" },
			permission: "ask",
		});
		const custom = await service.save({
			name: "custom",
			description: "",
			prompt: "p",
			tools: [],
			enabled: false,
			memoryAccess: { global: "read", project: "off" },
			permission: "full",
		});
		const listed = (await service.list({})).find((bot) => bot.id === custom.id);
		expect(listed).toMatchObject({
			enabled: false,
			memoryAccess: { global: "read", project: "off" },
			permission: "full",
		});
	});

	it("refuses to disable the main bot", async () => {
		const { service } = botSetup();
		await expect(
			service.save({ id: "main", name: "Main", description: "", prompt: "p", tools: [], enabled: false }),
		).rejects.toThrow(/^bot-main-cannot-disable:/);
	});
});

describe("a disabled bot", () => {
	it("is refused at dispatch with a stable reason but stays in the roster", async () => {
		const { agentDir, runtime } = botSetup();
		writeFileSync(join(agentDir, "agents", "helper.md"), file(`enabled: false\n${SCHEDULE}`));
		const entry = (await runtime.catalog(undefined, false)).find((bot) => bot.bot.id === "helper");
		expect(entry?.bot.state).not.toBe("invalid");
		if (!entry) throw new Error("helper missing from the roster");
		await expect(assertBotDispatchable(entry)).rejects.toThrow(/^bot-disabled:/);
	});

	it("hands its routines to the clock switched off; an enabled bot's stay on", async () => {
		const { agentDir, runtime } = botSetup();
		writeFileSync(join(agentDir, "agents", "helper.md"), file(`enabled: false\n${SCHEDULE}`));
		writeFileSync(
			join(agentDir, "agents", "other.md"),
			`---\nid: other\nname: other\n${SCHEDULE}\n---\n\nHelp.`,
		);
		const routines = await routineBots(runtime);
		expect(routines.find((bot) => bot.botId === "helper")?.schedule.map((e) => e.enabled)).toEqual([false]);
		expect(routines.find((bot) => bot.botId === "other")?.schedule.map((e) => e.enabled)).toEqual([true]);
	});
});

function memoryWorld() {
	const root = tempRoot();
	const project = join(root, "project");
	mkdirSync(project);
	const store = new MemoryStore(join(root, "agent", "memory", "memory.db"));
	stores.push(store);
	const host = (access?: BotMemoryAccess, botDefault?: "project" | "global"): MemoryToolHost => ({
		store: () => store,
		writer: async () => ({
			author: "bot:helper",
			...(access ? { access } : {}),
			...(botDefault ? { botDefault } : {}),
		}),
	});
	const ctx = { cwd: project, isProjectTrusted: () => true, sessionManager: { getSessionId: () => "s1" } };
	const run = (tool: unknown, params: Record<string, unknown>) =>
		(tool as ToolDefinition).execute("t", params as never, undefined, undefined, ctx as never);
	return { project, store, host, run };
}

const entry = (name: string, layer: "project" | "global") => ({
	type: "user",
	name,
	body: `${name} body`,
	layer,
});

describe("memory access", () => {
	it("leaves an off layer's index out and keeps a read layer's index in", async () => {
		const { project, store, host, run } = memoryWorld();
		await run(makeOwnedMemorySaveTool(host()), entry("全局偏好", "global"));
		await run(makeOwnedMemorySaveTool(host()), entry("项目偏好", "project"));
		const index = (access: BotMemoryAccess) => childIndex(store, { id: "helper", access }, project, true);
		expect(index({ global: "readwrite", project: "readwrite" })).toMatch(/全局偏好[\s\S]*项目偏好/);
		expect(index({ global: "read", project: "off" })).toContain("全局偏好");
		expect(index({ global: "read", project: "off" })).not.toContain("项目偏好");
		expect(index({ global: "off", project: "read" })).not.toContain("全局偏好");
		expect(index({ global: "off", project: "read" })).toContain("项目偏好");
	});

	it("refuses writes to a read layer, reads and writes to an off layer, and a non-writable default layer", async () => {
		const { host, run } = memoryWorld();
		const access: BotMemoryAccess = { global: "off", project: "read" };
		const save = makeOwnedMemorySaveTool(host(access));
		await expect(run(save, entry("a", "project"))).rejects.toThrow(/项目记忆只有读权限/);
		await expect(run(save, entry("b", "global"))).rejects.toThrow(/全局记忆已关闭/);
		await expect(run(save, { action: "read", file: "x.md", layer: "global" })).rejects.toThrow(
			/全局记忆已关闭/,
		);
		await expect(run(save, { action: "forget", file: "x.md", layer: "project" })).rejects.toThrow(
			/只有读权限/,
		);
		const byDefault = makeOwnedMemorySaveTool(host({ global: "readwrite", project: "read" }, "project"));
		await expect(run(byDefault, { type: "user", name: "c", body: "c" })).rejects.toThrow(
			/项目记忆只有读权限/,
		);
		const note = makeMemoryNoteTool(host(access));
		await expect(run(note, { title: "n", layer: "project" })).rejects.toThrow(/只有读权限/);
		const open = makeOwnedMemorySaveTool(host({ global: "readwrite", project: "readwrite" }));
		await expect(run(open, entry("d", "project"))).resolves.toMatchObject({ details: { layer: "project" } });
	});

	it("memory_search returns only readable layers and refuses when none is", async () => {
		const { project, store, host, run } = memoryWorld();
		await run(makeMemoryNoteTool(host()), { title: "项目观察", layer: "project" });
		await run(makeMemoryNoteTool(host()), { title: "全局观察", layer: "global" });
		const search = (layers: ("project" | "global")[]) =>
			makeMemoryReadTools(
				store,
				canonicalProjectId(project),
				() => null,
				async () => layers,
			)[0];
		const titles = async (layers: ("project" | "global")[]) =>
			((await run(search(layers), { query: "" })).details as { hits: { title: string }[] }).hits.map(
				(h) => h.title,
			);
		expect(await titles(["global"])).toEqual(["全局观察"]);
		expect((await titles(["project", "global"])).sort()).toEqual(["全局观察", "项目观察"].sort());
		expect((await run(search([]), { query: "" })).details).toMatchObject({
			hits: [],
			error: expect.stringMatching(/已关闭/),
		});
	});
});

describe("the main session follows the main bot's memoryAccess", () => {
	const mainBots = (memoryAccess: BotMemoryAccess) => ({
		identityForSession: async () => ({
			botId: "main",
			name: "Main",
			source: "builtin" as const,
			role: "main" as const,
		}),
		mainBot: async () => ({ bot: { memoryAccess } }),
	});

	it("drops the project index from the system prompt, reads only open layers and refuses read-only writes", async () => {
		const { project, store, host, run } = memoryWorld();
		await run(makeOwnedMemorySaveTool(host()), entry("项目偏好", "project"));
		const prompt = (index: boolean) =>
			(
				desktopLoaderOptions(
					{ appendSystemPrompt: [], additionalSkillPaths: [] },
					project,
					undefined,
					undefined,
					index,
				) as {
					appendSystemPrompt: string[];
				}
			).appendSystemPrompt.join("\n");
		expect(prompt(true)).toContain("项目偏好");
		expect(prompt(false)).not.toContain("项目偏好");
		const bots = mainBots({ global: "read", project: "off" });
		expect(await mainReadableLayers(bots)()).toEqual(["global"]);
		const [save] = sessionMemoryTools(store, bots);
		await expect(run(save, entry("x", "global"))).rejects.toThrow(/全局记忆只有读权限/);
		await expect(run(save, entry("y", "project"))).rejects.toThrow(/项目记忆已关闭/);
	});
});

const meta = (permission: "ask" | "full", main = false): BotMeta => ({
	id: main ? "main" : "helper",
	permission,
	state: "ready",
	issues: [],
	approval: "approved",
	confirmedBefore: false,
	main,
	overridesBuiltin: false,
});

describe("permission full", () => {
	function asker() {
		const asked: string[] = [];
		const confirm = async (title: string) => {
			asked.push(title);
			return false;
		};
		return { asked, confirm };
	}

	it("auto-allows a normal request but still asks for sessionOnly, explicit and bot-definition ones", async () => {
		const { asked, confirm } = asker();
		const full = botPermissionConfirm({ name: "helper", bot: meta("full") }, confirm);
		expect(await full("write /etc/x", "", { kind: "path" })).toBe(true);
		expect(await full("bash: npm test", "", { kind: "command" })).toBe(true);
		expect(await full("bash: rm -rf build", "", { kind: "command", sessionOnly: true })).toBe(false);
		expect(await full("run bot", "", { kind: "bot-definition", explicit: true })).toBe(false);
		expect(await full("run bot", "", { kind: "bot-definition" })).toBe(false);
		expect(asked).toEqual(["bash: rm -rf build", "run bot", "run bot"]);
	});

	it("ask and the main bot keep asking", async () => {
		const { asked, confirm } = asker();
		expect(
			await botPermissionConfirm({ name: "helper", bot: meta("ask") }, confirm)("t1", "", { kind: "path" }),
		).toBe(false);
		expect(
			await botPermissionConfirm({ name: "main", bot: meta("full", true) }, confirm)("t2", "", {
				kind: "path",
			}),
		).toBe(false);
		expect(asked).toEqual(["t1", "t2"]);
	});

	it("in a child gate: an outside write runs unasked, an irreversible command still asks, a memory-file write is blocked unasked", async () => {
		const root = tempRoot();
		const agentDir = join(root, "agent");
		const cwd = join(root, "project");
		mkdirSync(cwd);
		const { asked, confirm } = asker();
		const child = { cwd, parentSessionId: "parent", agent: { name: "helper", bot: meta("full") } };
		const { gate } = makeChildPermissionGate({}, agentDir, child, confirm);
		if (typeof gate === "function" || !("factory" in gate)) throw new Error("expected inline extension");
		const handlers: ((event: ToolCallEvent, ctx: ExtensionContext) => Promise<unknown>)[] = [];
		gate.factory({
			on: (_event: string, handler: never) => handlers.push(handler),
		} as unknown as ExtensionAPI);
		const ctx = { cwd, ui: { confirm: async () => false } } as unknown as ExtensionContext;
		const call = (toolName: string, input: Record<string, unknown>) =>
			handlers[0]?.({ type: "tool_call", toolCallId: "tc", toolName, input } as ToolCallEvent, ctx);
		expect(await call("write", { path: join(root, "outside", "x.txt"), content: "x" })).toBeUndefined();
		expect(await call("bash", { command: "rm -rf build" })).toMatchObject({ block: true });
		expect(await call("write", { path: join(cwd, ".pi", "memory", "x.md"), content: "x" })).toMatchObject({
			block: true,
		});
		expect(asked).toHaveLength(1);
	});
});
