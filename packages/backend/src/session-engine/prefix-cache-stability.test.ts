import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { collapseSystemMessages, getSystemMessageText, normalizeContext } from "@earendil-works/pi-ai";
import { formatSkillsForPrompt, type PendingNamespace } from "@earendil-works/pi-coding-agent";
import type { JsonRpcMessage, McpTransport, McpTransportMessageListener } from "@earendil-works/pi-mcp";
import { Type } from "typebox";
import { expect, it, vi } from "vitest";
import { mainSessionCoreExtensions } from "../services/session-codemode-and-tools";
import {
	createDroneToolSearchExtension,
	DRONE_MCP_IDLE_EVICT_TURNS,
	isCollapseSystemMessagesModel,
} from "../services/tool-search-wrapper";
import {
	ensureHotSlotCurrentAlias,
	stabilizeHotSlotSkillPath,
	stabilizeHotSlotSkillsResult,
} from "./hot-slot-skill-path";
import {
	createLazyMcpExtension,
	MCP_TAIL_UPDATE_CUSTOM_TYPE,
	stripTransientConnectingText,
} from "./mcp-lazy-extension";
import { HostMcpTransportPool } from "./mcp-transport-pool";
import { bundledWinsOptions } from "./package-allowlist";
import {
	DefaultResourceLoader,
	type ExtensionAPI,
	type ExtensionContext,
	type InlineExtension,
	type McpServerEntry,
	SettingsManager,
	type ToolDefinition,
} from "./sdk";

const GOOGLE_ULTRA = { api: "google-interactions", provider: "google-ai-ultra", id: "gemini-4-neon" };
const DEEPSEEK = { api: "openai-completions", provider: "deepseek", id: "deepseek-chat" };
const noop = () => undefined;
const noopUnsub = () => noop;
const mountExt = (ext: InlineExtension, pi: ExtensionAPI) =>
	typeof ext === "function" ? ext(pi) : ext.factory(pi);
const makeServer = (name: string, exposure: "codemode" | "deferred", desc: string): McpServerEntry => ({
	name,
	scope: "global",
	source: "/tmp/mcp.json",
	config: { command: "npx", exposure, description: desc },
});
const makeTool = (name: string, description: string, exposure: "direct" | "deferred", snippet?: string) =>
	({
		name,
		label: name,
		description,
		exposure,
		...(snippet ? { promptSnippet: snippet, promptGuidelines: [`Use ${name}`] } : {}),
		parameters: Type.Object({}),
		execute: async () => ({ content: [{ type: "text" as const, text: "ok" }], details: {} }),
	}) as unknown as ToolDefinition;

function makeMcpTransport(name: string, holdInit?: () => Promise<void>): McpTransport {
	const listeners = new Set<McpTransportMessageListener>();
	return {
		start: async () => undefined,
		async send(message: unknown) {
			const msg = message as { id?: unknown; method?: string };
			if (msg.id === undefined) return;
			if (msg.method === "initialize" && holdInit) await holdInit();
			const result =
				msg.method === "initialize"
					? {
							protocolVersion: "2025-03-26",
							capabilities: { tools: {} },
							serverInfo: { name, version: "1.0.0" },
							instructions: `${name} ready`,
						}
					: msg.method === "tools/list"
						? { tools: [{ name: "ping", description: `Ping ${name}`, inputSchema: { type: "object" } }] }
						: {};
			queueMicrotask(() => {
				for (const fn of listeners) fn({ jsonrpc: "2.0", id: msg.id, result } as JsonRpcMessage);
			});
		},
		close: async () => undefined,
		onMessage: (fn) => {
			listeners.add(fn);
			return () => listeners.delete(fn);
		},
		onError: noopUnsub,
		onClose: noopUnsub,
	};
}

type PromptSkill = { name: string; description: string; filePath: string; baseDir: string };

async function runPromptTurn(
	tools: ReadonlyMap<string, ToolDefinition>,
	activeTools: readonly string[],
	emit: (ev: string, payload?: unknown) => Promise<unknown>,
	skills: readonly PromptSkill[],
) {
	const toolSnippets: Record<string, string> = {};
	const toolGuidelines: Record<string, string[]> = {};
	for (const t of tools.values()) {
		if (t.promptSnippet || t.name.startsWith("mcp__"))
			toolSnippets[t.name] = t.promptSnippet ?? t.description;
		if (t.promptGuidelines?.length || t.name.startsWith("mcp__")) {
			toolGuidelines[t.name] = t.promptGuidelines?.length ? [...t.promptGuidelines] : [`Use ${t.name}`];
		}
	}
	const opts = {
		customPrompt: undefined as string | undefined,
		selectedTools: [...activeTools],
		hiddenTools: [] as string[],
		toolSnippets,
		toolGuidelines,
		promptGuidelines: ["Stay accurate"],
		sections: {} as Record<string, string | undefined>,
		skills: skills.map((s) => ({ ...s, disableModelInvocation: false })),
	};
	await emit("before_agent_start", { systemPromptOptions: opts });
	const sections = {
		preamble: opts.customPrompt ?? "",
		...Object.fromEntries(
			Object.entries(opts.sections).filter((e): e is [string, string] => e[1] !== undefined),
		),
		skills: formatSkillsForPrompt(opts.skills as never, "read").trim(),
	};
	const head = collapseSystemMessages(
		normalizeContext({ messages: [{ role: "system", content: "", sections, timestamp: 0 }] }),
	).messages[0];
	return {
		sections: opts.sections,
		skills: opts.skills,
		prompt: head?.role === "system" ? getSystemMessageText(head) : "",
	};
}

function makeSessionHarness(model: { api: string; provider: string; id: string }) {
	const handlers = new Map<string, Array<(ev: unknown, ctx: ExtensionContext) => unknown>>();
	const tools = new Map<string, ToolDefinition>([
		["read", makeTool("read", "Read files", "direct", "Read file contents")],
		["bash", makeTool("bash", "Run bash commands", "direct", "Run shell commands")],
	]);
	const pendingNamespaces = new Map<string, PendingNamespace>();
	let activeTools = ["read", "bash", "tool_search", "codemode"];
	let setActiveCalls = 0;
	const pi = {
		on: (ev: string, fn: (ev: unknown, ctx: ExtensionContext) => unknown) =>
			void handlers.set(ev, [...(handlers.get(ev) ?? []), fn]),
		registerTool: (def: ToolDefinition) => void tools.set(def.name, def),
		registerToolRenderer: noop,
		registerCommand: noop,
		appendEntry: noop,
		getSettings: () => ({ codemode: { mode: "on", inlineBudget: 500 } }),
		getAllTools: () => [...tools.values()],
		getActiveTools: () => [...activeTools],
		setActiveTools: (next: string[]) => {
			setActiveCalls += 1;
			activeTools = [...next];
		},
		getMcpServers: () => [],
		registerPendingNamespace(ns: PendingNamespace["namespace"], ready: Promise<void>) {
			pendingNamespaces.set(ns.name, { namespace: ns, ready });
			void ready.finally(() => pendingNamespaces.delete(ns.name));
		},
		getPendingNamespaces: () => [...pendingNamespaces.values()],
	} as unknown as ExtensionAPI;
	const ctx = {
		cwd: "/tmp/project",
		mode: "rpc",
		hasUI: true,
		model,
		isProjectTrusted: () => true,
		sessionManager: { getSessionId: () => "sess-prefix-cache-stability" },
		ui: { notify: vi.fn(), setStatus: vi.fn() },
	} as unknown as ExtensionContext;
	const emit = async (ev: string, payload: unknown = {}) => {
		let last: unknown;
		for (const fn of handlers.get(ev) ?? []) last = (await fn(payload, ctx)) ?? last;
		return last;
	};
	return {
		pi,
		ctx,
		tools,
		pendingNamespaces,
		emit,
		buildTurn: (skills: readonly PromptSkill[]) => runPromptTurn(tools, activeTools, emit, skills),
		getActiveTools: () => [...activeTools],
		getSetActiveCalls: () => setActiveCalls,
		resetSetActiveCalls: () => {
			setActiveCalls = 0;
		},
		tailNotice: async (messages: AgentMessage[]) =>
			((await emit("context", { messages })) as { messages: AgentMessage[] }).messages.at(-1),
	};
}

function expectZeroDrift(
	a: { sections: Record<string, string | undefined>; prompt: string },
	b: { sections: Record<string, string | undefined>; prompt: string },
) {
	for (const key of ["mcp_servers", "codemode", "tools", "rules"] as const) {
		expect(a.sections[key]).toBe(b.sections[key]);
	}
	expect(a.prompt).toBe(b.prompt);
}

async function setupGoogleUltraSession(root: string) {
	const skillDir = join(root, "hot-slots", "slots", "0.46.0-seq100-aaaa", "ext", "skills", "demo");
	mkdirSync(skillDir, { recursive: true });
	const skillFile = join(skillDir, "SKILL.md");
	writeFileSync(skillFile, "---\nname: demo\ndescription: Demo\n---\n# Demo\n", "utf8");
	let releaseInit: (() => void) | undefined;
	const initGate = new Promise<void>((r) => {
		releaseInit = r;
	});
	const pool = new HostMcpTransportPool({
		idleTtlMs: 60_000,
		baseFactory: (e) => makeMcpTransport(e.name, e.name === "tooluniverse" ? () => initGate : undefined),
	});
	const servers = [
		makeServer("tooluniverse", "codemode", "Scientific catalog"),
		makeServer("playwright", "deferred", "Browser control"),
	];
	const h = makeSessionHarness(GOOGLE_ULTRA);
	mountExt(
		createDroneToolSearchExtension({
			listConfiguredMcpServers: () => ["playwright", "tooluniverse"],
			midSessionEvict: true,
		}),
		h.pi,
	);
	for (const ext of mainSessionCoreExtensions()) mountExt(ext, h.pi);
	createLazyMcpExtension({ transportPool: pool, loadConfig: () => ({ servers: [...servers], errors: [] }) })(
		h.pi,
	);
	await h.emit("session_start");
	h.pi.registerPendingNamespace({ name: "mcp__tooluniverse", description: "Catalog" }, initGate);
	return {
		h,
		releaseInit: () => releaseInit?.(),
		rawSkills: [{ name: "demo", description: "Demo", filePath: skillFile, baseDir: skillDir }],
	};
}

async function loadHotSlotSkills(cwd: string, agentDir: string, slotDir: string) {
	const settingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted: true });
	const skillRoot = join(slotDir, "ext", "skills");
	const opts = bundledWinsOptions(
		{ cwd, agentDir, settingsManager },
		{ skillDirs: [skillRoot], roots: [slotDir] },
		{},
	);
	const loader = new DefaultResourceLoader({
		cwd,
		agentDir,
		settingsManager,
		additionalSkillPaths: [skillRoot],
		skillsOverride: opts.skillsOverride,
	});
	await loader.reload();
	const skills = loader.getSkills().skills;
	return { skills, formatted: formatSkillsForPrompt(skills, "read") };
}

it("holds byte-for-byte zero drift across MCP connect, lazy activation & idle turns under google-interactions, refreshing on session_compact", async () => {
	const root = mkdtempSync(join(tmpdir(), "drone-prefix-cache-"));
	try {
		const { h, releaseInit, rawSkills } = await setupGoogleUltraSession(root);
		const baseMsgs = [
			{ role: "user", content: [{ type: "text", text: "turn" }], timestamp: 1 },
		] as AgentMessage[];
		const t1 = await h.buildTurn(rawSkills);
		expect(t1.sections.rules ?? "").toContain("capability_acquire");
		expect(t1.sections.codemode ?? "").not.toContain("(connecting:");
		expect(t1.sections.mcp_servers ?? "").not.toContain("(connecting:");
		expect(t1.sections.codemode).toContain("mcp__tooluniverse");
		expect(t1.sections.mcp_servers).toContain("mcp__playwright");
		expect(t1.skills[0]?.filePath).toContain(join("hot-slots", "current"));
		expect(t1.skills[0]?.filePath).not.toContain("seq100");
		const t1Tools = h.getActiveTools();
		releaseInit();
		await vi.waitFor(() => expect(h.tools.has("mcp__tooluniverse__ping")).toBe(true));
		await vi.waitFor(() => expect(h.pendingNamespaces.size).toBe(0));
		expectZeroDrift(await h.buildTurn(rawSkills), t1);
		expect(h.getActiveTools()).toEqual(t1Tools);
		expect(await h.tailNotice(baseMsgs)).toMatchObject({
			customType: MCP_TAIL_UPDATE_CUSTOM_TYPE,
			content: expect.stringContaining("mcp__tooluniverse"),
		});
		await h.emit("tool_call", { toolName: "tool_search", input: { query: "playwright" } });
		await h.tools
			.get("tool_search")
			?.execute("tc-s", { query: "playwright" } as never, undefined, undefined, h.ctx as never);
		expect(h.getActiveTools()).toContain("mcp__playwright__ping");
		const toolsAfterUnlock = h.getActiveTools();
		expectZeroDrift(await h.buildTurn(rawSkills), t1);
		expect(await h.tailNotice(baseMsgs)).toMatchObject({
			customType: MCP_TAIL_UPDATE_CUSTOM_TYPE,
			content: expect.stringContaining("mcp__playwright"),
		});
		h.resetSetActiveCalls();
		for (let i = 0; i < DRONE_MCP_IDLE_EVICT_TURNS + 5; i += 1) await h.emit("turn_start");
		expect(h.getSetActiveCalls()).toBe(0);
		expect(h.getActiveTools()).toEqual(toolsAfterUnlock);
		expectZeroDrift(await h.buildTurn(rawSkills), t1);
		await h.emit("session_compact");
		expect(h.getActiveTools()).not.toContain("mcp__playwright__ping");
		const t5 = await h.buildTurn(rawSkills);
		expect(t5.sections.codemode ?? "").not.toContain("(connecting:");
		expect(t5.sections.codemode).not.toBe(t1.sections.codemode);
		expectZeroDrift(await h.buildTurn(rawSkills), t5);
		await h.emit("session_shutdown");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

it("keeps mid-session idle tool eviction for non-collapsing providers and classifies collapseSystemMessages models", async () => {
	const collapse = [
		GOOGLE_ULTRA,
		{ api: "google-generative-ai" },
		{ api: "google-vertex" },
		{ api: "bedrock-converse-stream" },
		{ provider: "google" },
	];
	expect(collapse.every(isCollapseSystemMessagesModel)).toBe(true);
	expect(
		[DEEPSEEK, { api: "anthropic-messages", provider: "anthropic" }, undefined].some(
			isCollapseSystemMessagesModel,
		),
	).toBe(false);
	const h = makeSessionHarness(DEEPSEEK);
	h.tools.set("mcp__alpha__query", makeTool("mcp__alpha__query", "External alpha query", "deferred"));
	mountExt(
		createDroneToolSearchExtension({ listConfiguredMcpServers: () => [], midSessionEvict: true }),
		h.pi,
	);
	await h.tools
		.get("tool_search")
		?.execute("tc-1", { query: "mcp__alpha__query" } as never, undefined, undefined, h.ctx as never);
	expect(h.getActiveTools()).toContain("mcp__alpha__query");
	for (let i = 0; i < DRONE_MCP_IDLE_EVICT_TURNS - 1; i += 1) await h.emit("turn_start");
	expect(h.getActiveTools()).toContain("mcp__alpha__query");
	await h.emit("turn_start");
	expect(h.getActiveTools()).not.toContain("mcp__alpha__query");
});

it("stabilizes hot-slot skill <location> across rolling updates and handles Windows/conflict fallbacks safely", async () => {
	const root = mkdtempSync(join(tmpdir(), "drone-hotslot-skill-"));
	try {
		const [agentDir, cwd] = [join(root, "agent"), join(root, "project")];
		const slots = ["0.46.0-seq100-aaaa", "0.46.1-seq101-bbbb"].map((id) =>
			join(agentDir, "drone", "nsh", "hot-slots", "slots", id),
		);
		const relSkill = join("ext", "skills", "bio-seq");
		slots.forEach((dir, idx) => {
			mkdirSync(join(dir, relSkill), { recursive: true });
			writeFileSync(
				join(dir, relSkill, "SKILL.md"),
				`---\nname: bio-seq\ndescription: Bio\n---\n# Slot ${idx + 1}\n`,
			);
		});
		mkdirSync(cwd, { recursive: true });
		const [before, after] = [
			await loadHotSlotSkills(cwd, agentDir, slots[0] ?? ""),
			await loadHotSlotSkills(cwd, agentDir, slots[1] ?? ""),
		];
		expect(after.formatted).toBe(before.formatted);
		expect(after.formatted).toContain(join("hot-slots", "current", relSkill, "SKILL.md"));
		expect(after.formatted).not.toMatch(/seq10[01]/u);
		expect(readFileSync(after.skills.find((s) => s.name === "bio-seq")?.filePath ?? "", "utf8")).toContain(
			"Slot 2",
		);
		const winDir = join(root, "r", "hot-slots", "slots", "0.46.0-seq200-cc", "skills");
		const winSkill = join(winDir, "SKILL.md");
		mkdirSync(winDir, { recursive: true });
		writeFileSync(winSkill, "---\nname: x\ndescription: X\n---\n");
		const eperm = () => {
			throw Object.assign(new Error("EPERM"), { code: "EPERM" });
		};
		expect(stabilizeHotSlotSkillPath(winSkill, { platform: "win32", createSymlink: eperm })).toBe(winSkill);
		const conflictDir = join(root, "conflict", "hot-slots");
		mkdirSync(join(conflictDir, "current"), { recursive: true });
		mkdirSync(join(conflictDir, "slots", "0.46.0-seq300-dd"), { recursive: true });
		expect(ensureHotSlotCurrentAlias(conflictDir, "0.46.0-seq300-dd")).toBeUndefined();
		expect(stripTransientConnectingText("- mcp__x (connecting: its tools are not listed yet): Desc")).toBe(
			"- mcp__x: Desc",
		);
		const plain = { name: "plain", description: "P", filePath: "/tmp/p/SKILL.md", baseDir: "/tmp/p" };
		expect(
			stabilizeHotSlotSkillsResult({ skills: [plain as never], diagnostics: [] }).skills[0]?.filePath,
		).toBe("/tmp/p/SKILL.md");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
