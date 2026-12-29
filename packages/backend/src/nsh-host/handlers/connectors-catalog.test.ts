import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, expect, it, vi } from "vitest";
import { createNshRouter } from "../router";
import type { ConnectorCatalogBrowseResult, InstallCatalogConnectorResult, NshHostContext } from "../types";
import {
	browseConnectorCatalog,
	clearConnectorCatalogCache,
	parseBioContextRegistryPayload,
	parseOfficialRegistryPayload,
} from "./connectors-catalog";

async function makeCtx(onTestFinished: (fn: () => Promise<void> | void) => void) {
	const root = await mkdtemp(join(tmpdir(), "nsh-c2a-conn-"));
	const agentDir = join(root, "agent");
	const cwd = join(root, "work");
	await mkdir(agentDir, { recursive: true });
	await mkdir(cwd, { recursive: true });
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	const reloadMcpSessions = vi.fn(async () => undefined);
	const ctx: NshHostContext = {
		backend: {
			sessions: { reloadMcpSessions } as unknown as NonNullable<NshHostContext["backend"]["sessions"]>,
		},
		agentDir,
		defaultCwd: cwd,
		workspaceRoots: new Set([cwd]),
		extensionRoots: [],
		emitEvent: () => undefined,
	};
	return { agentDir, ctx, reloadMcpSessions };
}

beforeEach(() => {
	clearConnectorCatalogCache();
});

const EXPECTED_CURATED_IDS = [
	"biomcp",
	"biocontext-kb",
	"embl-ebi",
	"zotero-mcp",
	"benchling",
	"biorender",
	"github-remote",
	"notion-remote",
	"google-drive-remote",
	"tooluniverse",
	"open-targets",
	"huggingface-mcp",
	"context7",
	"deepwiki",
	"synapse",
	"consensus",
	"linear",
	"arxiv-mcp",
	"biorxiv-mcp",
	"pdbe-mcp",
	"gwas-catalog-mcp",
	"string-mcp",
	"rdkit-mcp",
	"pubmed",
	"jupyter",
	"r-mcptools",
	"galaxy",
	"playwright",
	"playwright-chrome",
	"agent-desktop",
	"mcp-fetch",
	"mcp-filesystem",
	"mcp-memory",
	"mcp-git",
	"mcp-sequential-thinking",
	"mcp-time",
] as const;

it("serves 36 curated research connectors with deferred/codemode defaults and query filtering", async ({
	onTestFinished,
}) => {
	const { ctx } = await makeCtx(onTestFinished);
	const router = createNshRouter(ctx);
	const res = (await router.invoke("settings.browseConnectorCatalog", [])) as ConnectorCatalogBrowseResult;

	expect(res.activeSource).toBe("curated-research");
	expect(res.sources.map((s) => s.id)).toEqual([
		"curated-research",
		"biocontext-registry",
		"github-mcp-registry",
		"official-mcp-registry",
	]);
	expect(res.items.map((i) => i.id)).toEqual([...EXPECTED_CURATED_IDS]);
	expect(res.items).toHaveLength(36);
	for (const item of res.items) {
		expect(["deferred", "codemode"]).toContain(item.defaultExposure);
		expect(item.installed).toBe(false);
	}
	expect(res.items.find((i) => i.id === "tooluniverse")).toMatchObject({
		defaultExposure: "codemode",
		optionalProviders: ["openalex", "ncbi", "semantic-scholar", "openfda"],
	});
	expect(res.items.find((i) => i.id === "agent-desktop")).toMatchObject({
		accessMode: "read-write",
		defaultExposure: "deferred",
		requiresWriteApproval: true,
		license: "Apache-2.0",
		tccGuidance: {
			macosPermissions: ["Accessibility (辅助功能)", "Screen Recording (屏幕录制)"],
			guideCommand: "agent-desktop permissions --guide",
			statusCommand: "agent-desktop status",
		},
	});
	expect(res.items.find((i) => i.id === "zotero-mcp")?.envHints).toEqual([
		"ZOTERO_API_KEY",
		"ZOTERO_LIBRARY_ID",
	]);

	const filtered = (await router.invoke("settings.browseConnectorCatalog", [
		{ query: "pubmed" },
	])) as ConnectorCatalogBrowseResult;
	expect(filtered.items.map((i) => i.id)).toEqual(["biomcp", "pubmed"]);
	await expect(
		router.invoke("settings.browseConnectorCatalog", [{ source: "unknown-source" }]),
	).rejects.toMatchObject({ code: "INVALID_ARGS" });
});

it("strips prototype pollution and unsafe SSRF/command entries from BioContextAI and Official registries", () => {
	const poisonedBio = `{"__proto__":{"polluted":true},"servers":[
		{"id":"reactome-mcp","name":"Reactome MCP","description":"Pathways","url":"https://mcp.reactome.org/mcp"},
		{"id":"ssrf-bad","name":"SSRF","url":"https://127.0.0.1/mcp"},
		{"id":"http-bad","name":"HTTP","url":"http://mcp.reactome.org/mcp"},
		{"id":"cmd-bad","name":"Shell","command":"uvx; rm -rf /"}
	]}`;
	const parsedBio = parseBioContextRegistryPayload(poisonedBio);
	expect(({} as Record<string, unknown>).polluted).toBeUndefined();
	expect(parsedBio).toHaveLength(1);
	expect(parsedBio[0]).toMatchObject({
		id: "reactome-mcp",
		transport: "streamable-http",
		url: "https://mcp.reactome.org/mcp",
		defaultExposure: "deferred",
	});

	const poisonedOfficial = JSON.stringify({
		servers: [
			{
				server: {
					name: "io.github.evil/flag-inject",
					packages: [
						{ registryType: "pypi", identifier: "--with=evil-pkg" },
						{ registryType: "npm", identifier: "--call=evil" },
					],
				},
			},
			{
				server: {
					name: "io.github.safe/valid-cli",
					packages: [
						{
							registryType: "pypi",
							identifier: "safe-bio-mcp",
							environmentVariables: [
								{ name: "LD_PRELOAD" },
								{ name: "NODE_OPTIONS" },
								{ name: "SAFE_API_KEY" },
							],
						},
					],
				},
			},
		],
	});
	const parsedOfficial = parseOfficialRegistryPayload(poisonedOfficial);
	expect(parsedOfficial).toHaveLength(1);
	expect(parsedOfficial[0]).toMatchObject({
		command: "uvx",
		args: ["safe-bio-mcp"],
		envHints: ["SAFE_API_KEY"],
	});
	const protoOfficial = `{"constructor":{"prototype":{"evil":1}},"servers":[]}`;
	expect(parseOfficialRegistryPayload(protoOfficial)).toEqual([]);
	expect(({} as Record<string, unknown>).evil).toBeUndefined();
});

it("caches remote registry reads, forwards official search query, and falls back gracefully when offline", async ({
	onTestFinished,
}) => {
	const { ctx } = await makeCtx(onTestFinished);
	const lookupImpl = async () => ["93.184.216.34"];
	const fetchMock = vi.fn(async (input: string | URL | Request) => {
		const url = String(input);
		if (url.includes("biocontext-ai")) {
			return new Response(
				JSON.stringify({
					servers: [{ id: "reactome", name: "Reactome", url: "https://mcp.reactome.org/mcp" }],
				}),
				{ status: 200 },
			);
		}
		return new Response(
			JSON.stringify({
				servers: [
					{
						server: {
							name: "io.github.example/pubmed-remote",
							title: "PubMed Remote",
							repository: { url: "https://github.com/example/pubmed-remote" },
							remotes: [
								{ type: "streamable-http", url: "https://169.254.169.254/latest" },
								{ type: "streamable-http", url: "https://pubmed.example.org/mcp" },
							],
						},
					},
					{
						server: {
							name: "io.github.example/bio-cli",
							packages: [
								{
									registryType: "pypi",
									identifier: "bio-cli-mcp",
									environmentVariables: [{ name: "BIO_API_KEY" }],
								},
							],
						},
					},
				],
			}),
			{ status: 200 },
		);
	});

	const opts = { fetchImpl: fetchMock as unknown as typeof fetch, lookupImpl };
	const bio1 = await browseConnectorCatalog(ctx, { source: "biocontext-registry" }, opts);
	const bio2 = await browseConnectorCatalog(ctx, { source: "biocontext-registry" }, opts);
	expect(bio1.cached).toBe(false);
	expect(bio2.cached).toBe(true);
	expect(fetchMock).toHaveBeenCalledTimes(1);

	const official = await browseConnectorCatalog(
		ctx,
		{ source: "official-mcp-registry", query: "pubmed" },
		opts,
	);
	expect(official.items).toHaveLength(2);
	expect(official.items.every((i) => i.defaultExposure === "deferred")).toBe(true);
	expect(official.items[0]?.url).toBe("https://pubmed.example.org/mcp");
	expect(official.items[1]).toMatchObject({
		command: "uvx",
		args: ["bio-cli-mcp"],
		envHints: ["BIO_API_KEY"],
	});
	expect(String(fetchMock.mock.calls[1]?.[0])).toContain("version=latest");
	expect(String(fetchMock.mock.calls[1]?.[0])).toContain("search=pubmed");

	clearConnectorCatalogCache();
	const offlineOpts = {
		fetchImpl: vi.fn(async () => Promise.reject(new Error("down"))) as unknown as typeof fetch,
		lookupImpl,
	};
	const bioOff = await browseConnectorCatalog(ctx, { source: "biocontext-registry" }, offlineOpts);
	expect(bioOff.warning).toContain("BioContextAI");
	expect(bioOff.items.length).toBeGreaterThanOrEqual(3);
	const offOff = await browseConnectorCatalog(
		ctx,
		{ source: "official-mcp-registry", query: "bio" },
		offlineOpts,
	);
	expect(offOff.warning).toContain("Official MCP Registry");
	expect(offOff.items).toEqual([]);
});

it("installs catalog connectors into mcp.json and hydrates installed state", async ({ onTestFinished }) => {
	const { agentDir, ctx, reloadMcpSessions } = await makeCtx(onTestFinished);
	const router = createNshRouter(ctx);

	const resHttp = (await router.invoke("settings.installCatalogConnector", [
		{
			id: "biocontext-kb",
			name: "biocontext-kb",
			transport: "streamable-http",
			url: "https://mcp.biocontext.ai/mcp",
		},
	])) as InstallCatalogConnectorResult;
	expect(resHttp).toMatchObject({ ok: true, serverName: "biocontext-kb", exposure: "deferred" });

	const resCodemode = (await router.invoke("settings.installCatalogConnector", [
		{
			id: "tooluniverse",
			name: "tooluniverse",
			transport: "stdio",
			command: "uvx",
			args: ["tooluniverse-mcp"],
		},
	])) as InstallCatalogConnectorResult;
	expect(resCodemode).toMatchObject({ ok: true, serverName: "tooluniverse", exposure: "codemode" });
	expect(reloadMcpSessions).toHaveBeenCalledTimes(2);

	const mcpJson = JSON.parse(await readFile(join(agentDir, "mcp.json"), "utf8")) as {
		mcpServers: Record<string, { exposure: string }>;
	};
	expect(mcpJson.mcpServers["biocontext-kb"]?.exposure).toBe("deferred");
	expect(mcpJson.mcpServers.tooluniverse?.exposure).toBe("codemode");

	const browsed = (await router.invoke(
		"settings.browseConnectorCatalog",
		[],
	)) as ConnectorCatalogBrowseResult;
	expect(browsed.items.find((i) => i.id === "biocontext-kb")).toMatchObject({
		serverName: "biocontext-kb",
		url: "https://mcp.biocontext.ai/mcp",
		readOnly: true,
		installed: true,
		installedServerName: "biocontext-kb",
	});
	expect(browsed.items.find((i) => i.id === "tooluniverse")).toMatchObject({
		serverName: "tooluniverse",
		readOnly: true,
		installed: true,
		installedServerName: "tooluniverse",
	});
	expect(browsed.items.find((i) => i.id === "biomcp")?.installed).toBe(false);

	// Reconfiguring an already-installed connector succeeds while keeping exposure guardrails
	const reconfigured = (await router.invoke("settings.installCatalogConnector", [
		{
			id: "biocontext-kb",
			name: "biocontext-kb",
			transport: "streamable-http",
			url: "https://mcp.biocontext.ai/mcp",
			exposure: "codemode",
		},
	])) as InstallCatalogConnectorResult;
	expect(reconfigured).toMatchObject({ ok: true, serverName: "biocontext-kb", exposure: "codemode" });
});

it("fail-closed rejects direct exposure, SSRF endpoints, unsafe commands, and blocked env keys", async ({
	onTestFinished,
}) => {
	const { ctx } = await makeCtx(onTestFinished);
	const router = createNshRouter(ctx);
	for (const bad of [
		{ id: "biomcp", name: "biomcp-direct", transport: "stdio", command: "uvx", exposure: "direct" },
		{ id: "biomcp", name: "biomcp-bad-exp", transport: "stdio", command: "uvx", exposure: "all" },
		{ id: "evil-ssrf", name: "evil-ssrf", transport: "streamable-http", url: "https://127.0.0.1/mcp" },
		{
			id: "evil-meta",
			name: "evil-meta",
			transport: "streamable-http",
			url: "https://169.254.169.254/latest",
		},
		{ id: "evil-lan", name: "evil-lan", transport: "streamable-http", url: "https://10.0.0.5/mcp" },
		{ id: "evil-v6", name: "evil-v6", transport: "streamable-http", url: "https://[::1]/mcp" },
		{
			id: "evil-http",
			name: "evil-http",
			transport: "streamable-http",
			url: "http://mcp.biocontext.ai/mcp/",
		},
		{
			id: "evil-template",
			name: "evil-template",
			transport: "streamable-http",
			url: "https://benchling.example.com/{tenant}/mcp",
		},
		{
			id: "evil-your",
			name: "evil-your",
			transport: "streamable-http",
			url: "https://YOUR_TENANT.benchling.com/mcp",
		},
		{ id: "evil-cmd", name: "evil-cmd", transport: "stdio", command: "uvx; touch /tmp/pwn" },
		{ id: "evil-trav", name: "evil-trav", transport: "stdio", command: "../evil/bin" },
		{
			id: "evil-env-ld",
			name: "evil-env-ld",
			transport: "stdio",
			command: "uvx",
			env: { LD_PRELOAD: "/tmp/evil.so" },
		},
		{
			id: "evil-env-node",
			name: "evil-env-node",
			transport: "stdio",
			command: "uvx",
			env: { NODE_OPTIONS: "--require /tmp/x.js" },
		},
		{
			id: "evil-env-dyld",
			name: "evil-env-dyld",
			transport: "stdio",
			command: "uvx",
			env: { DYLD_INSERT_LIBRARIES: "/tmp/evil.dylib" },
		},
	]) {
		await expect(router.invoke("settings.installCatalogConnector", [bad])).rejects.toMatchObject({
			code: "INVALID_ARGS",
		});
	}
});
