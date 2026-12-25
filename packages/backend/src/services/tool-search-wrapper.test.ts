import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, PendingNamespace, ToolDefinition } from "@earendil-works/pi-coding-agent";
import {
	TURN_GATE_POLICY_CHANNEL,
	type TurnGatePolicy,
	type TurnGatePolicyRequest,
} from "@gyoungwe/drone-contracts";
import { Type } from "typebox";
import { describe, expect, it } from "vitest";
import { readConfiguredMcpServers } from "./tool-search-namespace";
import {
	createDroneToolSearchExtension,
	DRONE_TOOL_SEARCH_DEFAULT_LIMIT,
	DRONE_TOOL_SEARCH_MAX_LIMIT,
	type DroneToolSearchOptions,
} from "./tool-search-wrapper";

function setupHarness(
	tools: Array<{
		name: string;
		description: string;
		exposure: "direct" | "deferred" | "codemode";
		parameters?: unknown;
	}>,
	initialActive: string[],
	options?: DroneToolSearchOptions,
	pendingNamespaces?: PendingNamespace[],
	turnGatePolicy?: TurnGatePolicy,
) {
	let active = [...initialActive];
	let registered: ToolDefinition | undefined;
	const handlers = new Map<string, Array<(event: unknown, ctx?: unknown) => unknown>>();
	const pi = {
		events: {
			emit: (channel: string, payload: unknown) => {
				if (channel === TURN_GATE_POLICY_CHANNEL && turnGatePolicy) {
					(payload as TurnGatePolicyRequest).policy = turnGatePolicy;
				}
			},
		},
		getActiveTools: () => [...active],
		setActiveTools: (next: string[]) => {
			active = [...next];
		},
		...(pendingNamespaces ? { getPendingNamespaces: () => pendingNamespaces } : {}),
		getAllTools: () =>
			tools.map((t) => ({
				name: t.name,
				description: t.description,
				exposure: t.exposure,
				parameters: t.parameters ?? Type.Object({}),
				sourceInfo: {
					path: "<test>",
					source: "test",
					scope: "user" as const,
					origin: "top-level" as const,
				},
			})),
		registerTool: (def: ToolDefinition) => {
			registered = def;
		},
		on: (event: string, handler: (event: unknown, ctx?: unknown) => unknown) => {
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
			return () => {
				const cur = handlers.get(event);
				if (cur)
					handlers.set(
						event,
						cur.filter((h) => h !== handler),
					);
			};
		},
	} as unknown as ExtensionAPI;

	const ext = createDroneToolSearchExtension(options);
	if (typeof ext === "function") ext(pi);
	else ext.factory(pi);
	if (!registered) throw new Error("tool_search was not registered");
	const tool = registered;
	return {
		tool,
		run: (params: Record<string, unknown>, ctx: Record<string, unknown> = {}) =>
			tool.execute("call", params as never, undefined as never, undefined, ctx as never),
		getActive: () => active,
		emit: (event: string, payload: unknown = {}) => {
			for (const handler of handlers.get(event) ?? []) handler(payload, {});
		},
	};
}

describe("createDroneToolSearchExtension", () => {
	const deferredTools = Array.from({ length: 8 }, (_, idx) => ({
		name: `bio_analysis_tool_${idx + 1}`,
		description: `Bioinformatics analysis helper ${idx + 1} for genomics data`,
		exposure: "deferred" as const,
	}));

	it("prepends already-available direct/active tools when searching for subagent", async () => {
		const { run } = setupHarness(
			[
				{ name: "subagent", description: "Dispatch child specialist bots", exposure: "direct" },
				{ name: "bot_roster", description: "List available bots", exposure: "direct" },
				{ name: "knowledge_search", description: "Search vault knowledge", exposure: "direct" },
				...deferredTools,
			],
			["tool_search", "subagent", "bot_roster", "knowledge_search"],
		);
		const result = await run({ query: "subagent delegate knowledge bot" });
		const text = result.content[0]?.type === "text" ? result.content[0].text : "";
		expect(text.split("\n")[0]).toContain("Already available (direct/active, no load needed):");
		expect(text.split("\n")[0]).toContain("subagent");
		expect((result.details as { alreadyAvailable?: string[] }).alreadyAvailable).toContain("subagent");
	});

	it("defaults limit to 3 and clamps explicit limit to 5", async () => {
		const { run, getActive } = setupHarness(deferredTools, ["tool_search"]);
		const loaded1 = (
			(await run({ query: "bioinformatics analysis genomics" })).details as { loaded: string[] }
		).loaded;
		expect(loaded1.length).toBeLessThanOrEqual(DRONE_TOOL_SEARCH_DEFAULT_LIMIT);
		expect(getActive().length).toBe(1 + loaded1.length);

		const { run: run2 } = setupHarness(deferredTools, ["tool_search"]);
		const res2 = await run2({ query: "bioinformatics analysis genomics", limit: 20 });
		expect((res2.details as { loaded: string[] }).loaded.length).toBeLessThanOrEqual(
			DRONE_TOOL_SEARCH_MAX_LIMIT,
		);
	});

	it("loads only the single exact deferred tool on exact name query", async () => {
		const { run, getActive } = setupHarness(
			[
				{
					name: "evidence_freeze_plan",
					description: "Freeze analysis plan with SHA-256",
					exposure: "deferred",
				},
				{ name: "evidence_capture", description: "Capture evidence manifest", exposure: "deferred" },
				...deferredTools,
			],
			["tool_search"],
		);
		const res = await run({ query: "evidence_freeze_plan" });
		expect((res.details as { loaded: string[] }).loaded).toEqual(["evidence_freeze_plan"]);
		expect(getActive()).toEqual(["tool_search", "evidence_freeze_plan"]);
	});
});

describe("createDroneToolSearchExtension edge guards", () => {
	it("short-circuits exact active tool query without loading unrelated deferred tools or mutating active set", async () => {
		const { tool, getActive } = setupHarness(
			[
				{ name: "subagent", description: "Dispatch child specialist bots", exposure: "direct" },
				{ name: "bio_analysis_tool_1", description: "Bioinformatics helper", exposure: "deferred" },
			],
			["tool_search", "subagent"],
		);
		const res = await tool.execute(
			"call-5",
			{ query: "subagent" } as never,
			undefined as never,
			undefined,
			{} as never,
		);
		expect(res.details as { loaded: string[]; alreadyAvailable?: string[] }).toEqual({
			loaded: [],
			alreadyAvailable: ["subagent"],
		});
		expect(getActive()).toEqual(["tool_search", "subagent"]);
	});

	it("avoids 3-char mid-word false positives in alreadyAvailable and refuses undeclarable MCP schemas", async () => {
		const { tool, getActive } = setupHarness(
			[
				{ name: "subagent", description: "Dispatch child specialist bots", exposure: "direct" },
				{ name: "ask_user", description: "Ask user a question", exposure: "direct" },
				{ name: "deliver_files", description: "Deliver output files", exposure: "direct" },
				{
					name: "mcp__bad_schema",
					description: "Bad MCP schema tool",
					exposure: "deferred",
					parameters: { type: "object", properties: { "$bad<key>": { type: "string" } } },
				},
			],
			["tool_search", "subagent", "ask_user", "deliver_files"],
		);

		const genRes = await tool.execute(
			"call-6",
			{ query: "gen" } as never,
			undefined as never,
			undefined,
			{} as never,
		);
		expect((genRes.details as { alreadyAvailable?: string[] }).alreadyAvailable).toBeUndefined();

		const badRes = await tool.execute(
			"call-7",
			{ query: "mcp__bad_schema" } as never,
			undefined as never,
			undefined,
			{} as never,
		);
		expect((badRes.details as { loaded: string[] }).loaded).toEqual([]);
		expect(getActive()).not.toContain("mcp__bad_schema");
	});

	it("does not report active tools solely from description overlap", async () => {
		const { tool } = setupHarness(
			[
				{
					name: "subagent",
					description: "Dispatch child specialist bots for genomics analysis",
					exposure: "direct",
				},
				{ name: "bio_analysis_tool_1", description: "Genomics analysis helper", exposure: "deferred" },
			],
			["tool_search", "subagent"],
		);
		const res = await tool.execute(
			"call-8",
			{ query: "genomics analysis" } as never,
			undefined as never,
			undefined,
			{} as never,
		);
		expect((res.details as { alreadyAvailable?: string[] }).alreadyAvailable).toBeUndefined();
	});
});

describe("createDroneToolSearchExtension MCP namespace scoping", () => {
	it("scopes explicit MCP namespace queries strictly to that server and never pulls cross-server tools", async () => {
		const { tool, getActive } = setupHarness(
			[
				{
					name: "mcp__biocontext_kb__search_gene",
					description: "Search gene knowledge in BioContext KB",
					exposure: "deferred",
				},
				{
					name: "mcp__galaxy__run_workflow",
					description: "Run Galaxy bioinformatics workflow for biocontext kb analysis",
					exposure: "deferred",
				},
				{
					name: "mcp__magpie__read_resource",
					description: "Read magpie resource for biocontext",
					exposure: "deferred",
				},
			],
			["tool_search"],
			{ listConfiguredMcpServers: () => ["biocontext-kb", "galaxy", "magpie", "chembl-mcp"] },
		);

		const bioRes = await tool.execute(
			"call-ns-1",
			{ query: "mcp__biocontext_kb" } as never,
			undefined as never,
			undefined,
			{} as never,
		);
		const loaded = (bioRes.details as { loaded: string[] }).loaded;
		expect(loaded).toEqual(["mcp__biocontext_kb__search_gene"]);
		expect(getActive()).not.toContain("mcp__galaxy__run_workflow");
		expect(getActive()).not.toContain("mcp__magpie__read_resource");

		// Configured in mcp.json but no tools registered yet -> deterministic diagnostic, no cross-server pull
		const chemblRes = await tool.execute(
			"call-ns-2",
			{ query: "chembl" } as never,
			undefined as never,
			undefined,
			{} as never,
		);
		const chemblText = chemblRes.content[0]?.type === "text" ? chemblRes.content[0].text : "";
		expect(chemblRes.details).toMatchObject({
			loaded: [],
			server: "chembl-mcp",
			namespace: "chembl_mcp",
			reason: "configured_but_unregistered",
		});
		expect(chemblText).toContain("chembl-mcp");
		expect(chemblText).toContain("no registered tools");
		expect(getActive()).not.toContain("mcp__galaxy__run_workflow");
	});
});

describe("createDroneToolSearchExtension pending & configured MCP discovery", () => {
	it("recognizes Pi 1.10.0 pending MCP namespaces even when absent from mcp.json", async () => {
		const { tool, getActive } = setupHarness(
			[
				{
					name: "mcp__galaxy__run_workflow",
					description: "Run Galaxy workflow for pubmed live literature",
					exposure: "deferred",
				},
			],
			["tool_search"],
			{ listConfiguredMcpServers: () => [] },
			[
				{
					namespace: { name: "mcp__pubmed_live", aliases: ["pubmed-live"] },
					ready: new Promise<void>(() => {
						/* intentionally unresolved pending namespace */
					}),
				},
			],
		);

		const res = await tool.execute(
			"call-ns-pending",
			{ query: "pubmed-live" } as never,
			undefined as never,
			undefined,
			{} as never,
		);
		expect(res.details).toMatchObject({
			loaded: [],
			server: "pubmed-live",
			namespace: "pubmed_live",
			pending: true,
			reason: "configured_but_unregistered",
		});
		expect(getActive()).not.toContain("mcp__galaxy__run_workflow");
	});

	it("readConfiguredMcpServers recognizes both mcpServers and servers keys", () => {
		const cwd = mkdtempSync(join(tmpdir(), "drone-mcp-servers-"));
		try {
			mkdirSync(join(cwd, ".pi"), { recursive: true });
			writeFileSync(
				join(cwd, ".pi", "mcp.json"),
				JSON.stringify({
					servers: {
						"pubmed-alt": { enabled: true },
						"disabled-srv": { enabled: false },
					},
				}),
				"utf8",
			);
			expect(readConfiguredMcpServers(cwd, false)).not.toContain("pubmed-alt");
			const servers = readConfiguredMcpServers(cwd, true);
			expect(servers).toContain("pubmed-alt");
			expect(servers).not.toContain("disabled-srv");
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});
});

describe("createDroneToolSearchExtension turn-gate filtering", () => {
	it("filters disabled tools out of exact, select:, fuzzy, and MCP namespace searches", async () => {
		const { run, getActive } = setupHarness(
			[
				{ name: "mcp__biomcp__variant_query", description: "ClinVar variants", exposure: "deferred" },
				{ name: "mcp__open_targets__search", description: "OpenTargets", exposure: "deferred" },
			],
			["tool_search"],
			{ listConfiguredMcpServers: () => ["biomcp", "open-targets"] },
			undefined,
			{ disabledTools: ["mcp__biomcp"] },
		);
		const ctx = { sessionManager: { getSessionId: () => "sess-1" } };
		expect(
			((await run({ query: "mcp__biomcp__variant_query" }, ctx)).details as { loaded?: string[] })?.loaded ??
				[],
		).toEqual([]);
		expect(
			((await run({ query: "select:mcp__biomcp__variant_query" }, ctx)).details as { blocked?: boolean })
				?.blocked,
		).toBe(true);
		expect((await run({ query: "biomcp" }, ctx)).details as { blocked?: boolean }).toMatchObject({
			blocked: true,
		});
		await run({ query: "ClinVar variants" }, ctx);
		expect(getActive()).not.toContain("mcp__biomcp__variant_query");
		await run({ query: "OpenTargets" }, ctx);
		expect(getActive()).toContain("mcp__open_targets__search");
		const disabledSelf = setupHarness(
			[{ name: "mcp__open_targets__search", description: "OpenTargets", exposure: "deferred" }],
			["tool_search"],
			{ listConfiguredMcpServers: () => [] },
			undefined,
			{ disabledTools: ["tool_search"] },
		);
		expect(
			((await disabledSelf.run({ query: "OpenTargets" }, ctx)).details as { blocked?: boolean })?.blocked,
		).toBe(true);
	});
});
