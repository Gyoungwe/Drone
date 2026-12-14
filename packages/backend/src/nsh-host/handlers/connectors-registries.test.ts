import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, expect, it, vi } from "vitest";
import type { NshHostContext } from "../types";
import {
	browseConnectorCatalog,
	clearConnectorCatalogCache,
	installCatalogConnector,
} from "./connectors-catalog";

async function makeCtx(onTestFinished: (fn: () => Promise<void> | void) => void) {
	const root = await mkdtemp(join(tmpdir(), "nsh-conn-reg-"));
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
	return { ctx };
}

function mockRegistryResponse(url: string): Response {
	if (url === "https://biocontext.ai/registry.json") {
		return new Response(
			JSON.stringify({
				"@graph": [
					{
						identifier: "biothings",
						name: "BioThings",
						codeRepository: "https://github.com/Augmented-Nature/BioThings-MCP-Server",
						url: "https://mcp.augmented-nature.example/mcp",
					},
					{
						identifier: "uniprot-mcp",
						name: "UniProt MCP",
						description: "UniProt protein lookup",
						codeRepository: "https://github.com/biocontext-ai/uniprot-mcp",
						url: "https://mcp.uniprot.example/mcp",
						license: "MIT",
					},
				],
			}),
			{ status: 200 },
		);
	}
	if (url.startsWith("https://api.mcp.github.com/v0.1/servers")) {
		return new Response(
			JSON.stringify({
				servers: [
					{
						server: {
							name: "io.github.posit/r-mcp",
							title: "Posit R MCP",
							description: "R statistics MCP",
							repository: { url: "https://github.com/posit-dev/r-mcp" },
							packages: [{ registryType: "npm", identifier: "@posit/r-mcp" }],
						},
						_meta: { github: { stargazerCount: 512, license: "MIT" } },
					},
				],
			}),
			{ status: 200 },
		);
	}
	return new Response(
		JSON.stringify({
			servers: [
				{
					server: {
						name: "io.spam/no-repo-no-pkg",
						remotes: [{ type: "streamable-http", url: "https://spam.example/mcp" }],
					},
				},
				{
					server: {
						name: "io.good/with-repo",
						repository: { url: "https://github.com/good/with-repo" },
						remotes: [{ type: "streamable-http", url: "https://good.example/mcp" }],
					},
				},
			],
		}),
		{ status: 200 },
	);
}

beforeEach(() => {
	clearConnectorCatalogCache();
});

it("fetches biocontext.ai JSON-LD, queries GitHub MCP Registry, filters Official low-quality entries, and blocks Augmented-Nature", async ({
	onTestFinished,
}) => {
	const { ctx } = await makeCtx(onTestFinished);
	const lookupImpl = vi.fn(async () => ["93.184.216.34"]);
	const fetchImpl = vi.fn(async (input: string | URL | Request) =>
		mockRegistryResponse(String(input)),
	) as unknown as typeof fetch;
	const opts = { fetchImpl, lookupImpl };

	const bio = await browseConnectorCatalog(ctx, { source: "biocontext-registry" }, opts);
	expect(bio.items.map((i) => i.id)).toEqual(["uniprot-mcp"]);

	const gh = await browseConnectorCatalog(ctx, { source: "github-mcp-registry", query: "r" }, opts);
	expect(gh.items).toHaveLength(1);
	expect(gh.items[0]).toMatchObject({
		sourceId: "github-mcp-registry",
		stars: 512,
		license: "MIT",
		homepage: "https://github.com/posit-dev/r-mcp",
	});

	const official = await browseConnectorCatalog(ctx, { source: "official-mcp-registry" }, opts);
	expect(official.items.map((i) => i.id)).toEqual(["io-good-with-repo"]);

	await expect(
		installCatalogConnector(ctx, {
			id: "augmented-nature-reactome",
			name: "Augmented-Nature Reactome",
			transport: "stdio",
			command: "uvx",
			args: ["reactome-mcp"],
		}),
	).rejects.toMatchObject({ code: "LICENSE_BLOCKED" });
});

it("includes the 13 newly added official remote and verified local research MCPs", async ({
	onTestFinished,
}) => {
	const { ctx } = await makeCtx(onTestFinished);
	const res = await browseConnectorCatalog(ctx, { source: "curated-research" });
	expect(res.items).toHaveLength(35);
	expect(res.items.find((i) => i.id === "open-targets")).toMatchObject({
		transport: "streamable-http",
		url: "https://mcp.platform.opentargets.org/mcp",
		authKind: "none",
		accessMode: "read-only",
	});
	expect(res.items.find((i) => i.id === "gwas-catalog-mcp")).toMatchObject({
		transport: "streamable-http",
		url: "https://www.ebi.ac.uk/gwas/mcp",
		authKind: "none",
	});
	expect(res.items.find((i) => i.id === "string-mcp")).toMatchObject({
		transport: "streamable-http",
		url: "https://mcp.string-db.org",
		authKind: "none",
	});
	expect(res.items.find((i) => i.id === "arxiv-mcp")).toMatchObject({
		transport: "stdio",
		command: "uvx",
		args: ["arxiv-mcp-server"],
	});
	expect(res.items.find((i) => i.id === "biorxiv-mcp")).toMatchObject({
		transport: "stdio",
		command: "npx",
		args: ["-y", "@cyanheads/biorxiv-mcp-server"],
	});
	expect(res.items.find((i) => i.id === "pdbe-mcp")).toMatchObject({
		transport: "stdio",
		command: "uvx",
		args: ["pdbe-mcp-server", "--server-type", "all"],
	});
});
