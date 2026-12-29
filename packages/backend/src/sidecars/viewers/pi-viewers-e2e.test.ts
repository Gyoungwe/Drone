import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { buildBuiltinPackManifest, getSciencePack, PluginRegistryStore } from "../../plugins";
import { createDroneToolSearchExtension } from "../../services/tool-search-wrapper";
import { createLazyMcpExtension } from "../../session-engine/mcp-lazy-extension";
import { mergeManagedScienceViewerMcpServers } from "../../session-engine/mcp-managed-viewers";
import { HostMcpTransportPool } from "../../session-engine/mcp-transport-pool";
import {
	type ExtensionAPI,
	type ExtensionContext,
	isMcpInputSchemaDeclarable,
	type LoadedMcpConfig,
	type ToolDefinition,
} from "../../session-engine/sdk";
import { SidecarSupervisor } from "../supervisor";
import { createScienceViewerTools, registerHostSidecarSupervisor } from "./session-tools";
import {
	AG_CITATIONS_MCP_SERVER_ID,
	AG_DATASET_MCP_SERVER_ID,
	CITATIONS_VIEWER_MCP_TOOLS,
	DATASET_VIEWER_MCP_TOOLS,
} from "./viewer-mcp";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
	while (cleanups.length > 0) await cleanups.pop()?.();
});

const EXTRACTION_FIXTURE = {
	references: [
		{
			id: "ref-1",
			title: "AlphaFold 3",
			authors: ["Abramson J"],
			year: "2024",
			doi: "10.1038/s41586-024-07487-w",
		},
	],
	citations: [
		{
			reference_ids: ["ref-1"],
			snippets: ["AlphaFold 3 accurately predicts joint biomolecular structures."],
			attributed_points: [{ text: "AlphaFold 3 predicts joint biomolecular structures.", snippet_index: 0 }],
		},
	],
};

const DATA_FIXTURE = {
	status: "ready",
	answer: [
		{ gene: "BRCA1", score: 0.91, notes: "curated" },
		{ gene: "TP53", score: 0.98, notes: "verified" },
	],
};

const SCHEMA_FIXTURE = {
	type: "object",
	properties: {
		gene: { type: "string", title: "Gene Symbol" },
		score: { type: "number", title: "Confidence Score" },
		notes: { type: "string", title: "Notes" },
	},
};

async function writeDiskFixtures(cwd: string) {
	await Promise.all([
		writeFile(join(cwd, "extraction.json"), JSON.stringify(EXTRACTION_FIXTURE)),
		writeFile(
			join(cwd, "verification.json"),
			JSON.stringify([{ ref_id: "ref-1", status: "CORRECT", matched_source: "CrossRef" }]),
		),
		writeFile(
			join(cwd, "fact_check.json"),
			JSON.stringify([
				{
					ref_id: "ref-1",
					claim: "AlphaFold 3 predicts joint biomolecular structures.",
					verdict: "SUPPORTED",
					evidence: "Table 1 demonstrates high accuracy across complexes.",
				},
			]),
		),
		writeFile(
			join(cwd, "manuscript.md"),
			"--- PAGE 1 ---\nAlphaFold 3 accurately predicts joint biomolecular structures.",
		),
		writeFile(join(cwd, "data.json"), JSON.stringify(DATA_FIXTURE)),
		writeFile(join(cwd, "inputs.txt"), "PMC1001\nPMC1002\n"),
		writeFile(join(cwd, "schema.json"), JSON.stringify(SCHEMA_FIXTURE)),
	]);
}

async function seedScienceSandbox() {
	const root = await mkdtemp(join(tmpdir(), "drone-pi-viewers-e2e-"));
	const [agentDir, cwd] = [join(root, "agent"), join(root, "project")];
	await Promise.all([mkdir(agentDir, { recursive: true }), mkdir(cwd, { recursive: true })]);
	const supervisor = new SidecarSupervisor({ baseDataDir: join(root, "sidecars") });
	const unregister = registerHostSidecarSupervisor(agentDir, supervisor);
	cleanups.push(async () => {
		unregister();
		await supervisor.disposeAll();
		await rm(root, { recursive: true, force: true });
	});
	const packs = ["literature", "compute"]
		.map((id) => getSciencePack(id))
		.filter((p): p is NonNullable<typeof p> => Boolean(p));
	new PluginRegistryStore(agentDir).writeLocked({
		plugins: packs.map((pack, idx) => ({
			installId: `builtin-${idx + 1}`,
			pluginKey: pack.pluginKey,
			sourceKey: pack.sourceKey,
			sourceKind: "builtin_pack",
			revision: "r1",
			activeRevision: "r1",
			scope: "global",
			enabled: true,
			disabledProjects: [],
			disabledSkillIds: [],
			installedAt: new Date(0).toISOString(),
			updatedAt: new Date(0).toISOString(),
			manifest: buildBuiltinPackManifest(pack),
		})),
		componentOwners: {},
	});
	await writeDiskFixtures(cwd);
	return { root, agentDir, cwd, supervisor };
}

function makeFakePiHarness(cwd: string, sessionId: string) {
	const tools = new Map<string, ToolDefinition>();
	const active = new Set<string>(["tool_search"]);
	const handlers = new Map<string, Array<(ev: unknown, ctx: ExtensionContext) => unknown>>();
	const ctx = {
		cwd,
		mode: "rpc",
		isProjectTrusted: () => true,
		sessionManager: { getSessionId: () => sessionId },
		ui: { setStatus: () => undefined, notify: () => undefined },
	} as unknown as ExtensionContext & Parameters<ToolDefinition["execute"]>[4];
	const pi = {
		registerTool: (def: ToolDefinition) => {
			tools.set(def.name, def);
			if (def.exposure === "direct" || def.name === "tool_search") active.add(def.name);
		},
		unregisterTool: (name: string) => {
			tools.delete(name);
			active.delete(name);
		},
		registerToolRenderer: () => undefined,
		registerPendingNamespace: () => () => undefined,
		registerCommand: () => undefined,
		getAllTools: () => [...tools.values()],
		getActiveTools: () => [...active],
		setActiveTools: (names: string[]) => {
			active.clear();
			for (const n of names) active.add(n);
		},
		getPendingNamespaces: () => [],
		getMcpServers: () => [],
		on: (event: string, fn: (ev: unknown, c: ExtensionContext) => unknown) => {
			const list = handlers.get(event) ?? [];
			list.push(fn);
			handlers.set(event, list);
		},
		events: { emit: () => undefined },
	} as unknown as ExtensionAPI;
	const emit = async (event: string, payload: unknown) => {
		for (const fn of handlers.get(event) ?? []) await fn(payload, ctx);
	};
	return { pi, ctx, tools, active, emit };
}

async function searchTools(
	harness: ReturnType<typeof makeFakePiHarness>,
	query: string,
	limit = 5,
): Promise<string[]> {
	await harness.emit("tool_call", { toolName: "tool_search", input: { query } });
	const res = await harness.tools
		.get("tool_search")
		?.execute(`ts-${query}`, { query, limit } as never, undefined, undefined, harness.ctx);
	return (res?.details as { loaded?: string[] } | undefined)?.loaded ?? [];
}

async function callJsonTool<T>(
	tools: ReadonlyMap<string, ToolDefinition>,
	name: string,
	args: Record<string, unknown>,
	ctx: Parameters<ToolDefinition["execute"]>[4],
): Promise<{ res: Awaited<ReturnType<ToolDefinition["execute"]>> | undefined; json: T }> {
	const res = await tools.get(name)?.execute(`call-${name}`, args as never, undefined, undefined, ctx);
	const text = res?.content.find((c) => c.type === "text")?.text ?? "{}";
	return { res, json: JSON.parse(text) as T };
}

it("P0-2: shares identical declarable schemas across session-tools and viewer-mcp", async () => {
	const { cwd, supervisor } = await seedScienceSandbox();
	const sessionTools = createScienceViewerTools({ supervisor, cwd, getSessionId: () => "sess-schema" });
	const mcpByAlias = new Map<string, unknown>();
	for (const spec of [...CITATIONS_VIEWER_MCP_TOOLS, ...DATASET_VIEWER_MCP_TOOLS]) {
		expect(isMcpInputSchemaDeclarable(spec.inputSchema)).toBe(true);
		for (const alias of spec.aliases ?? []) mcpByAlias.set(alias, spec.inputSchema);
	}
	for (const tool of sessionTools) {
		expect(isMcpInputSchemaDeclarable(tool.parameters)).toBe(true);
		expect(tool.parameters).toBe(mcpByAlias.get(tool.name));
	}
});

it("P0-2: executes all 4 AG disk-path calls through createScienceViewerTools and returns loopback URLs", async () => {
	const { cwd, supervisor } = await seedScienceSandbox();
	const byName = new Map(
		createScienceViewerTools({ supervisor, cwd, getSessionId: () => "sess-ag-disk" }).map((t) => [t.name, t]),
	);
	const fakeCtx = { cwd } as never;

	const load = await callJsonTool<{
		ok: boolean;
		url?: string;
		data: { references: unknown[]; claims: unknown[] };
	}>(
		byName,
		"citations_load_audit",
		{
			extractionPath: "extraction.json",
			verificationPath: "verification.json",
			factCheckPath: "fact_check.json",
			manuscriptPath: "manuscript.md",
			tab: "BIBLIOGRAPHY",
		},
		fakeCtx,
	);
	expect(load.json.ok).toBe(true);
	expect(load.json.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/bootstrap$/u);
	expect(load.json.data.references).toHaveLength(1);
	expect(load.json.data.claims).toHaveLength(1);

	const opened = await callJsonTool<{ ok: boolean; url?: string; data: { rows: unknown[] } }>(
		byName,
		"dataset_open_run",
		{ dataFile: "data.json", inputsFile: "inputs.txt", schemaFile: "schema.json", status: "ready" },
		fakeCtx,
	);
	expect(opened.json.ok).toBe(true);
	expect(opened.json.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/bootstrap$/u);
	expect(opened.json.data.rows).toHaveLength(2);

	const updated = await callJsonTool<{ ok: boolean }>(
		byName,
		"dataset_update_run",
		{ reload: true, message: "disk refreshed" },
		fakeCtx,
	);
	expect(updated.json.ok).toBe(true);

	const view = await callJsonTool<{ ok: boolean; data: { rows: Array<{ values: { gene: string } }> } }>(
		byName,
		"dataset_set_view",
		{
			sorting: [{ id: "score", desc: true }],
			hiddenColumns: ["notes"],
			columnOrder: ["gene", "score"],
			pageSize: 100,
		},
		fakeCtx,
	);
	expect(view.json.ok).toBe(true);
	expect(view.json.data.rows[0]?.values.gene).toBe("TP53");
});

it("P0-2: discovers scientific-literature viewer MCPs via Pi tool_search and loads disk files with loopback URLs", async () => {
	const { agentDir, cwd } = await seedScienceSandbox();
	const pool = new HostMcpTransportPool({ agentDir, idleTtlMs: 0 });
	cleanups.push(() => pool.disposeAll());
	const harness = makeFakePiHarness(cwd, "sess-pi-mcp-e2e");

	const merged = mergeManagedScienceViewerMcpServers(
		{ servers: [], errors: [] } as LoadedMcpConfig,
		agentDir,
		cwd,
	);
	expect(merged.servers.map((s) => s.name)).toEqual([AG_CITATIONS_MCP_SERVER_ID, AG_DATASET_MCP_SERVER_ID]);
	expect(existsSync(join(agentDir, "mcp.json"))).toBe(false);

	createLazyMcpExtension({ transportPool: pool, loadConfig: () => merged })(harness.pi);
	const searchExt = createDroneToolSearchExtension({
		listConfiguredMcpServers: () => merged.servers.map((s) => s.name),
	});
	(typeof searchExt === "function" ? searchExt : searchExt.factory)(harness.pi);
	await harness.emit("session_start", {});

	const loadAuditName = (await searchTools(harness, AG_CITATIONS_MCP_SERVER_ID)).find((n) =>
		n.endsWith("__load_audit"),
	);
	expect(loadAuditName).toBeDefined();
	const cit = await callJsonTool<{ url?: string; references?: unknown[]; claims?: unknown[] }>(
		harness.tools,
		loadAuditName ?? "",
		{
			extractionPath: "extraction.json",
			verificationPath: "verification.json",
			factCheckPath: "fact_check.json",
			manuscriptPath: "manuscript.md",
		},
		harness.ctx,
	);
	expect(cit.json.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/bootstrap$/u);
	expect(cit.json.references).toHaveLength(1);
	expect(cit.json.claims).toHaveLength(1);

	const openRunName = (await searchTools(harness, "dataset_viewer")).find((n) => n.endsWith("__open_run"));
	const updateRunName = (await searchTools(harness, "dataset_viewer update_run", 3)).find((n) =>
		n.endsWith("__update_run"),
	);
	expect(openRunName).toBeDefined();
	expect(updateRunName).toBeDefined();

	const ds = await callJsonTool<{ url?: string; rows?: unknown[] }>(
		harness.tools,
		openRunName ?? "",
		{ dataFile: "data.json", inputsFile: "inputs.txt", schemaFile: "schema.json", status: "ready" },
		harness.ctx,
	);
	expect(ds.json.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/bootstrap$/u);
	expect(ds.json.rows).toHaveLength(2);

	const dsUpd = await callJsonTool<Record<string, unknown>>(
		harness.tools,
		updateRunName ?? "",
		{ reload: true, status: "ready" },
		harness.ctx,
	);
	expect(dsUpd.res?.isError).not.toBe(true);
});
