import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { createEventBus, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, it, vi } from "vitest";
import { readBundledExtensions } from "../extensions/bundled";
import {
	createAgentSession,
	DefaultResourceLoader,
	type ExtensionFactory,
	parseFrontmatter,
	SessionManager,
	SettingsManager,
} from "../session-engine/sdk";
import {
	activateAllowedDeferredTools,
	childExtensionOptions,
	MAX_DIRECT_CHILD_TOOLS,
} from "../tools/subagent/child-extensions";
import {
	childToolDiscoveryExtensions,
	resolveChildMcpServers,
	resolveChildSessionTools,
} from "../tools/subagent/child-mcp";

const HARNESS_AGENTS_DIR = resolve(import.meta.dirname, "../../../harness/agents");
const EXT_MODULES = resolve(import.meta.dirname, "../../../../extension-packages/node_modules");
const WORKSPACE_MODULES = resolve(import.meta.dirname, "../../../../node_modules");

const tempDirs: string[] = [];
afterEach(() => {
	vi.restoreAllMocks();
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function readAgentTools(botFile: string): string[] {
	const raw = readFileSync(join(HARNESS_AGENTS_DIR, botFile), "utf8");
	const { frontmatter } = parseFrontmatter<{ tools?: unknown }>(raw);
	return Array.isArray(frontmatter.tools)
		? frontmatter.tools.filter((t): t is string => typeof t === "string")
		: [];
}

function createMockMcpToolsExtension(): ExtensionFactory {
	return (pi) => {
		pi.registerTool({
			name: "mcp__biomcp__variant_query",
			label: "BioMCP Variant Query",
			description: "Query genomic variants from BioMCP",
			exposure: "deferred",
			parameters: { type: "object", properties: { variant: { type: "string" } } } as never,
			execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
		});
		pi.registerTool({
			name: "mcp__tooluniverse__run",
			label: "ToolUniverse Runner",
			description: "Run ToolUniverse tool via codemode",
			exposure: "codemode",
			parameters: { type: "object", properties: { tool: { type: "string" } } } as never,
			execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
		});
	};
}

async function openAssembledChildSession(opts: {
	botId: string;
	botFile: string;
	requestedMcpServers?: readonly string[];
	extraFactories?: ExtensionFactory[];
}) {
	const cwd = makeTempDir(`scout-${opts.botId}-cwd-`);
	const agentDir = makeTempDir(`scout-${opts.botId}-agent-`);
	const bundled = readBundledExtensions([EXT_MODULES, WORKSPACE_MODULES]);
	const declaredTools = readAgentTools(opts.botFile);
	const mcpServers = await resolveChildMcpServers(
		{ botId: opts.botId, canonicalCwd: cwd, mcpServers: opts.requestedMcpServers },
		{ projectTrusted: true },
	);
	const sessionTools = resolveChildSessionTools({
		botId: opts.botId,
		tools: declaredTools,
		mcpServers,
	});
	const settingsManager = SettingsManager.inMemory();
	const childExt = childExtensionOptions({
		cwd,
		agentDir,
		settings: settingsManager,
		botId: opts.botId,
		tools: declaredTools,
		allow: [],
		bundled,
	});
	const loader = new DefaultResourceLoader({
		cwd,
		agentDir,
		settingsManager,
		eventBus: createEventBus(),
		noExtensions: true,
		noSkills: true,
		noPromptTemplates: true,
		extensionFactories: [
			...childToolDiscoveryExtensions({ botId: opts.botId, mcpServers, tools: declaredTools }),
			...(mcpServers.length > 0 ? (opts.extraFactories ?? []) : []),
		],
		...childExt,
	});
	await loader.reload();
	const faux = fauxProvider({ provider: `scout-${opts.botId}-faux`, tokensPerSecond: 0 });
	const modelRuntime = await ModelRuntime.create({
		authPath: join(agentDir, "auth.json"),
		modelsPath: null,
		allowModelNetwork: false,
		refreshOnCreate: false,
	});
	modelRuntime.registerNativeProvider(faux.provider);
	vi.spyOn(modelRuntime, "hasConfiguredAuth").mockReturnValue(true);
	const { session } = await createAgentSession({
		cwd,
		agentDir,
		model: faux.getModel(),
		modelRuntime,
		tools: sessionTools,
		resourceLoader: loader,
		settingsManager,
		sessionManager: SessionManager.inMemory(cwd),
	});
	await session.bindExtensions({});
	activateAllowedDeferredTools(session, sessionTools);
	return { session, faux, declaredTools, mcpServers };
}

it("A1: non-review child with mcpServers gets tool_search + codemode and activates deferred mcp__biomcp__variant_query", async () => {
	const { session, faux } = await openAssembledChildSession({
		botId: "literature",
		botFile: "literature.md",
		requestedMcpServers: ["biomcp"],
		extraFactories: [createMockMcpToolsExtension()],
	});
	try {
		const initialActive = session.getActiveToolNames();
		expect(initialActive).toContain("tool_search");
		expect(initialActive).toContain("codemode");
		expect(initialActive).not.toContain("mcp__biomcp__variant_query");
		expect(session.getAllTools().map((t) => t.name)).toContain("mcp__tooluniverse__run");

		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("tool_search", { query: "variant_query" }), {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("Activated BioMCP variant_query."),
		]);
		await session.prompt("Find the BioMCP variant query tool");

		expect(session.getActiveToolNames()).toContain("mcp__biomcp__variant_query");
	} finally {
		session.dispose();
	}
});

it("A1 + A2: review child ignores mcpServers, stays read-only, and receives Phase 2-5 verification tools", async () => {
	const { session, declaredTools, mcpServers } = await openAssembledChildSession({
		botId: "review",
		botFile: "review.md",
		requestedMcpServers: ["biomcp"],
		extraFactories: [createMockMcpToolsExtension()],
	});
	try {
		expect(mcpServers).toEqual([]);
		expect(declaredTools).toContain("bot_report");
		const active = session.getActiveToolNames();
		const allNames = session.getAllTools().map((t) => t.name);
		expect(active).toEqual(
			expect.arrayContaining([
				"bio_db",
				"citation_verify",
				"show_image",
				"provenance_graph_query",
				"experiment_ledger_read",
			]),
		);
		expect(allNames.filter((name) => name.startsWith("mcp__"))).toEqual([]);
		for (const forbidden of [
			"write",
			"edit",
			"bash",
			"subagent",
			"omics_fetch",
			"analysis_run",
			"tool_search",
			"codemode",
		]) {
			expect(allNames).not.toContain(forbidden);
			expect(active).not.toContain(forbidden);
		}
	} finally {
		session.dispose();
	}
});

it("A2: literature child caps turn-1 active tools <= 8 and activates deferred literature_fulltext and citation_verify via tool_search", async () => {
	const { session, faux } = await openAssembledChildSession({
		botId: "literature",
		botFile: "literature.md",
	});
	try {
		const initialActive = session.getActiveToolNames();
		expect(initialActive.length).toBeLessThanOrEqual(MAX_DIRECT_CHILD_TOOLS);
		expect(initialActive).toContain("tool_search");

		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("tool_search", { query: "literature_fulltext" }), {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage(fauxToolCall("tool_search", { query: "citation_verify" }), {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("Activated literature verification tools."),
		]);
		await session.prompt("Activate literature_fulltext and citation_verify");

		const active = session.getActiveToolNames();
		expect(active).toEqual(expect.arrayContaining(["literature_fulltext", "citation_verify"]));
	} finally {
		session.dispose();
	}
});

it("A2: analysis child caps turn-1 active tools <= 8 and activates Phase 2-4 deferred tools via tool_search", async () => {
	const { session, faux } = await openAssembledChildSession({
		botId: "analysis",
		botFile: "analysis.md",
	});
	try {
		const initialActive = session.getActiveToolNames();
		expect(initialActive.length).toBeLessThanOrEqual(MAX_DIRECT_CHILD_TOOLS);
		expect(initialActive).toContain("tool_search");
		expect(initialActive).not.toContain("analysis_run");
		expect(initialActive).not.toContain("omics_fetch");

		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("tool_search", { query: "omics_fetch" }), {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage(fauxToolCall("tool_search", { query: "discovery kernel export" }), {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage(fauxToolCall("tool_search", { query: "evidence_freeze_plan" }), {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage(fauxToolCall("tool_search", { query: "experiment_ledger_record" }), {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage(fauxToolCall("tool_search", { query: "provenance_graph_record" }), {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("All Phase 3-4 deferred tools activated."),
		]);
		await session.prompt("Activate omics_fetch, kernel, study plan freeze, ledger, and provenance tools");

		expect(session.getActiveToolNames()).toEqual(
			expect.arrayContaining([
				"omics_fetch",
				"discovery_create_kernel",
				"discovery_execute_kernel",
				"discovery_export_script",
				"evidence_freeze_plan",
				"experiment_ledger_record",
				"provenance_graph_record",
			]),
		);
	} finally {
		session.dispose();
	}
});
