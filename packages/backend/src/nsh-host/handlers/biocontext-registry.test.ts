import { mkdir, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import type { NshHostContext } from "../types";
import {
	browseBioContextCatalog,
	getBioContextServerTools,
	resetBioContextRuntimeProbeCache,
} from "./biocontext-registry";

async function makeCtx(onTestFinished: (fn: () => Promise<void> | void) => void) {
	const root = await mkdtemp(join(tmpdir(), "nsh-biocontext-"));
	const agentDir = join(root, "agent");
	const cwd = join(root, "work");
	await mkdir(agentDir, { recursive: true });
	await mkdir(cwd, { recursive: true });
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	const ctx: NshHostContext = {
		backend: {
			sessions: {
				reloadMcpSessions: vi.fn(async () => undefined),
			} as unknown as NonNullable<NshHostContext["backend"]["sessions"]>,
		},
		agentDir,
		defaultCwd: cwd,
		workspaceRoots: new Set([cwd]),
		extensionRoots: [],
		emitEvent: () => undefined,
	};
	return { agentDir, ctx };
}

function buildToolsFixture() {
	const bigSchema = {
		type: "object",
		properties: Object.fromEntries(
			Array.from({ length: 20 }, (_, idx) => [
				`param_${idx}`,
				{ type: "string", description: "x".repeat(80) },
			]),
		),
	};
	return JSON.stringify({
		"mims-harvard/ToolUniverse": Array.from({ length: 2915 }, (_, idx) => ({
			name: `tu_tool_${idx}`,
			description: `ToolUniverse scientific assay function #${idx} ${"detail ".repeat(30)}`,
			input_schema: idx < 50 ? bigSchema : { type: "object" },
		})),
		"EBISPOT/ols4": Array.from({ length: 12 }, (_, idx) => ({
			name: `ols4_query_${idx}`,
			description: `Query biomedical ontology term ${idx}`,
			input_schema: bigSchema,
		})),
	});
}

function buildFixtures() {
	const registryItems: Array<Record<string, unknown>> = [
		{
			identifier: "Augmented-Nature/Blocked-MCP",
			name: "Blocked Vendor",
			description: "Filtered",
			codeRepository: "https://github.com/Augmented-Nature/Blocked-MCP",
			license: "Proprietary",
		},
		{
			identifier: "EBISPOT/ols4",
			name: "EMBL-EBI OLS4",
			description: "Ontology lookup service",
			codeRepository: "https://github.com/EBISPOT/ols4",
			license: "Apache-2.0",
		},
		{
			identifier: "mims-harvard/ToolUniverse",
			name: "ToolUniverse",
			description: "Drug discovery and protein pharmacology tool universe",
			codeRepository: "https://github.com/mims-harvard/ToolUniverse",
			license: "Apache-2.0",
		},
		{
			identifier: "genomoncology/biomcp",
			name: "BioMCP",
			description: "PubMed literature and clinical trials",
			codeRepository: "https://github.com/genomoncology/biomcp",
			license: "MIT",
		},
		{
			identifier: "metadata-only/unconfigured",
			name: "Metadata Only Genomics",
			description: "No mcp.json install entry",
			codeRepository: "https://github.com/example/meta-only",
			license: "MIT",
		},
	];
	const mcpServers: Record<string, unknown> = {
		"Augmented-Nature/Blocked-MCP": { url: "https://blocked.example/mcp" },
		"EBISPOT/ols4": { command: "npx", args: ["-y", "mcp-remote", "https://www.ebi.ac.uk/ols4/api/mcp"] },
		"mims-harvard/ToolUniverse": {
			command: "uv",
			args: ["run", "--with", "tooluniverse", "tooluniverse-smcp-stdio"],
		},
		"genomoncology/biomcp": {
			command: "uvx",
			args: ["--from", "biomcp-python", "biomcp", "run"],
			env: { NCBI_API_KEY: "", MCP_TRANSPORT_TYPE: "stdio", MCP_LOG_LEVEL: "info", UV_PYTHON: "3.12" },
		},
	};
	for (let i = 0; i < 50; i += 1) {
		const id = `org/genomics-server-${i}`;
		registryItems.push({
			identifier: id,
			name: `Genomics Server ${i}`,
			description: "Genomic variant analysis",
			codeRepository: `https://github.com/${id}`,
			license: "MIT",
		});
		mcpServers[id] = { url: `https://mcp-${i}.example.org/mcp` };
	}
	return {
		registryJson: JSON.stringify({ "@graph": registryItems }),
		mcpJson: JSON.stringify({ mcpServers }),
		toolsJson: buildToolsFixture(),
	};
}

function makeFixtureFetch(fixtures: ReturnType<typeof buildFixtures>): typeof fetch {
	return vi.fn(async (input: string | URL | Request) => {
		const url = String(input);
		if (url === "https://biocontext.ai/registry.json") {
			return new Response(fixtures.registryJson, { status: 200, headers: { etag: '"reg-v1"' } });
		}
		if (url === "https://biocontext.ai/mcp.json") {
			return new Response(fixtures.mcpJson, { status: 200, headers: { etag: '"mcp-v1"' } });
		}
		if (url === "https://biocontext.ai/mcp_tools.json") {
			return new Response(fixtures.toolsJson, { status: 200, headers: { etag: '"tools-v1"' } });
		}
		return new Response("Not found", { status: 404 });
	}) as unknown as typeof fetch;
}

it("left-joins registry.json + mcp.json, unwraps npx mcp-remote, and separates env keys", async ({
	onTestFinished,
}) => {
	const { ctx } = await makeCtx(onTestFinished);
	const fetchImpl = makeFixtureFetch(buildFixtures());
	const opts = {
		fetchImpl,
		lookupImpl: async () => ["93.184.216.34"],
		probeRuntimes: () => ({ uvx: true, uv: true, npx: false }),
	};
	const res = await browseBioContextCatalog(ctx, {}, opts);
	expect(res.offlineFallback).toBe(false);
	expect(res.cached).toBe(false);
	expect(res.installableCount).toBe(53);
	expect(res.items.some((i) => i.id.includes("Augmented-Nature"))).toBe(false);
	expect(res.items.some((i) => i.id === "metadata-only/unconfigured")).toBe(false);
	expect(res.runtimeAvailability).toEqual({ uvx: true, uv: true, npx: false });
	for (const item of res.items) expect("tools" in item).toBe(false);

	expect(res.items.find((i) => i.id === "EBISPOT/ols4")).toMatchObject({
		installMode: "cloud-https",
		transport: "streamable-http",
		url: "https://www.ebi.ac.uk/ols4/api/mcp",
		unwrappedFromMcpRemote: true,
		toolCount: 12,
		defaultExposure: "deferred",
	});
	expect(res.items.find((i) => i.id === "mims-harvard/ToolUniverse")).toMatchObject({
		defaultExposure: "codemode",
		toolCount: 2915,
		installMode: "local-stdio",
	});
	const biomcp = res.items.find((i) => i.id === "genomoncology/biomcp");
	expect(biomcp?.requiredSecretEnvKeys).toEqual(["NCBI_API_KEY"]);
	expect(biomcp?.benignEnvDefaults).toEqual({ MCP_TRANSPORT_TYPE: "stdio", MCP_LOG_LEVEL: "info" });

	const withMeta = await browseBioContextCatalog(ctx, { includeMetadataOnly: true }, opts);
	expect(withMeta.cached).toBe(true);
	expect(withMeta.items.find((i) => i.id === "metadata-only/unconfigured")?.installability).toBe(
		"metadata-only",
	);
});

it("compresses mcp_tools.json < 200 KB on disk and lazily serves server tools", async ({
	onTestFinished,
}) => {
	const { agentDir, ctx } = await makeCtx(onTestFinished);
	await browseBioContextCatalog(
		ctx,
		{},
		{
			fetchImpl: makeFixtureFetch(buildFixtures()),
			lookupImpl: async () => ["93.184.216.34"],
			probeRuntimes: () => ({ uvx: true, uv: true, npx: true }),
		},
	);
	const toolsIndexPath = join(agentDir, "drone", "cache", "biocontext-tools-index.json");
	expect((await stat(toolsIndexPath)).size).toBeLessThan(200 * 1024);
	expect(await readFile(toolsIndexPath, "utf8")).not.toContain("input_schema");
	const tuTools = await getBioContextServerTools(ctx, { id: "mims-harvard/ToolUniverse" });
	expect(tuTools.toolCount).toBe(2915);
	expect(tuTools.tools).toHaveLength(40);
	expect(tuTools.truncated).toBe(true);
	expect(tuTools.tools[0]?.description.length).toBeLessThanOrEqual(120);
});

it("uses 24h disk cache without network calls and renews via ETag 304 on refresh", async ({
	onTestFinished,
}) => {
	const { ctx } = await makeCtx(onTestFinished);
	let nowMs = 1_700_000_000_000;
	const lookupImpl = async () => ["93.184.216.34"];
	const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
		const url = String(input);
		const headers = (init?.headers ?? {}) as Record<string, string>;
		const inm = headers["If-None-Match"];
		if (url.endsWith("registry.json")) {
			if (inm === '"r1"') return new Response(null, { status: 304, headers: { etag: '"r1"' } });
			return new Response(
				JSON.stringify([{ identifier: "EBISPOT/ols4", name: "OLS4", description: "Ontology" }]),
				{ status: 200, headers: { etag: '"r1"' } },
			);
		}
		if (url.endsWith("mcp.json")) {
			if (inm === '"m1"') return new Response(null, { status: 304, headers: { etag: '"m1"' } });
			return new Response(
				JSON.stringify({ mcpServers: { "EBISPOT/ols4": { url: "https://www.ebi.ac.uk/ols4/api/mcp" } } }),
				{ status: 200, headers: { etag: '"m1"' } },
			);
		}
		return new Response(JSON.stringify({ "EBISPOT/ols4": [{ name: "search", description: "Search" }] }), {
			status: 200,
			headers: { etag: '"t1"' },
		});
	}) as unknown as typeof fetch;

	const opts = {
		fetchImpl,
		lookupImpl,
		now: () => nowMs,
		probeRuntimes: () => ({ uvx: false, uv: false, npx: true }),
	};

	const first = await browseBioContextCatalog(ctx, {}, opts);
	expect(first.cached).toBe(false);
	expect(fetchImpl).toHaveBeenCalledTimes(3);

	// Within 24h: zero network requests
	nowMs += 60 * 60 * 1000;
	const second = await browseBioContextCatalog(ctx, {}, opts);
	expect(second.cached).toBe(true);
	expect(fetchImpl).toHaveBeenCalledTimes(3);

	// Explicit refresh -> sends If-None-Match -> 304 Not Modified renews cache
	const refreshed = await browseBioContextCatalog(ctx, { refresh: true }, opts);
	expect(refreshed.cached).toBe(true);
	expect(refreshed.items).toHaveLength(1);
	expect(fetchImpl).toHaveBeenCalledTimes(5);
});

it("falls back to Offline Top 12 when offline and uncached", async ({ onTestFinished }) => {
	const { ctx } = await makeCtx(onTestFinished);
	resetBioContextRuntimeProbeCache();
	const res = await browseBioContextCatalog(
		ctx,
		{},
		{
			fetchImpl: vi.fn(async () => Promise.reject(new Error("offline"))) as unknown as typeof fetch,
			lookupImpl: async () => ["93.184.216.34"],
			probeRuntimes: () => ({ uvx: false, uv: false, npx: false }),
		},
	);
	expect(res.offlineFallback).toBe(true);
	expect(res.items).toHaveLength(12);
	expect(res.warning).toContain("Top 12");
	expect(res.cloudCount).toBeGreaterThanOrEqual(6);
});
