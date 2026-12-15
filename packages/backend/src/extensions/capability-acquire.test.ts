import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createEventBus } from "@earendil-works/pi-coding-agent";
import { CAPABILITY_ACQUIRE_TOOL_NAME, makeCapabilityAcquireTool } from "@gyoungwe/drone-harness";
import { beforeEach, expect, it, vi } from "vitest";
import { clearConnectorCatalogCache } from "../nsh-host/handlers/connectors-catalog";
import { attachCapabilityAcquireBridge, type CapabilityAcquireBridgeDeps } from "./capability-acquire-bridge";
import type { EventBus } from "./host-events";

const publicDns = async () => ["93.184.216.34"];

async function makeFixture(onTestFinished: (fn: () => Promise<void> | void) => void) {
	const root = await mkdtemp(join(tmpdir(), "drone-cap-acq-"));
	const agentDir = join(root, "agent");
	const cwd = join(root, "project");
	await mkdir(agentDir, { recursive: true });
	await mkdir(cwd, { recursive: true });
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	const reloadMcpSessions = vi.fn(async () => undefined);
	return { root, agentDir, cwd, reloadMcpSessions };
}

function makeWiredTool(
	deps: CapabilityAcquireBridgeDeps,
	opts: { cwd?: string; projectTrusted?: boolean; registeredTools?: () => readonly string[] } = {},
) {
	const bus = createEventBus();
	const detach = attachCapabilityAcquireBridge(
		bus as unknown as EventBus,
		{ cwd: opts.cwd ?? deps.defaultCwd, projectTrusted: opts.projectTrusted ?? false },
		deps,
	);
	return { tool: makeCapabilityAcquireTool(bus, opts.registeredTools), detach };
}

function makeSearchMockResponse(url: string): Response {
	if (url.includes("K-Dense-AI/scientific-agent-skills")) {
		return new Response(
			JSON.stringify({
				sha: "a".repeat(40),
				tree: [
					{ path: "skills/bulk-rnaseq/SKILL.md", type: "blob", mode: "100644" },
					{ path: "skills/deseq2/SKILL.md", type: "blob", mode: "100644" },
				],
			}),
			{ status: 200 },
		);
	}
	if (url.startsWith("https://skills.sh/api/search")) {
		return new Response(
			JSON.stringify({
				skills: [
					{ source: "K-Dense-AI/scientific-agent-skills", skillId: "bulk-rnaseq", installs: 500 },
					{ source: "Augmented-Nature/bad-bio", skillId: "rnaseq-bad", installs: 999 },
					{ source: "nextflow-io/agent-skills", skillId: "rnaseq-nf", installs: 120 },
				],
			}),
			{ status: 200 },
		);
	}
	if (url === "https://biocontext.ai/registry.json") {
		return new Response(
			JSON.stringify({
				"@graph": [
					{
						identifier: "biothings-blocked",
						name: "BioThings MCP",
						description: "RNAseq gene info",
						codeRepository: "https://github.com/Augmented-Nature/BioThings-MCP-Server",
						url: "https://mcp.augmented-nature.example/mcp",
					},
					{
						identifier: "string-bio",
						name: "STRING Protein Network",
						description: "Protein network for rnaseq pathway analysis",
						codeRepository: "https://github.com/biocontext-ai/string-mcp",
						url: "https://mcp.string-db.org/mcp",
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
							name: "io.github.biocontext-ai/string-mcp",
							title: "STRING MCP Duplicate",
							repository: { url: "https://github.com/biocontext-ai/string-mcp" },
							packages: [{ registryType: "pypi", identifier: "string-mcp" }],
						},
						_meta: { github: { stargazerCount: 88, license: "MIT" } },
					},
					{
						server: {
							name: "io.github.lab/rnaseq-mcp",
							title: "RNA-seq Helper MCP",
							repository: { url: "https://github.com/lab/rnaseq-mcp" },
							packages: [{ registryType: "pypi", identifier: "rnaseq-mcp" }],
						},
						_meta: { github: { stargazerCount: 340, license: "Apache-2.0" } },
					},
				],
			}),
			{ status: 200 },
		);
	}
	if (url.startsWith("https://registry.modelcontextprotocol.io/v0.1/servers")) {
		return new Response(
			JSON.stringify({
				servers: [
					{
						server: {
							name: "io.github.longtail/rare-assay-mcp",
							title: "Rare Assay MCP",
							repository: { url: "https://github.com/longtail/rare-assay-mcp" },
							packages: [{ registryType: "pypi", identifier: "rare-assay-mcp" }],
						},
					},
				],
			}),
			{ status: 200 },
		);
	}
	return new Response("not found", { status: 404 });
}

beforeEach(() => {
	clearConnectorCatalogCache();
});

it("registers as deferred and searches unified Skill + MCP catalogs over drone:capability-acquire/v1", async ({
	onTestFinished,
}) => {
	const { agentDir, cwd, reloadMcpSessions } = await makeFixture(onTestFinished);
	await mkdir(join(agentDir, "skills", "bulk-rnaseq"), { recursive: true });
	await writeFile(join(agentDir, "skills", "bulk-rnaseq", "SKILL.md"), "# Bulk RNA-seq");
	const fetchImpl = vi.fn(async (input: string | URL | Request) =>
		makeSearchMockResponse(String(input)),
	) as unknown as typeof fetch;

	const { tool, detach } = makeWiredTool({
		agentDir,
		defaultCwd: cwd,
		reloadMcpSessions,
		fetchOpts: { fetchImpl, lookupImpl: publicDns },
	});
	onTestFinished(detach);
	expect(tool.name).toBe(CAPABILITY_ACQUIRE_TOOL_NAME);
	expect((tool as { exposure?: string }).exposure).toBe("deferred");

	const res = await tool.execute(
		"call-1",
		{ action: "search", kind: "all", query: "rnaseq", limit: 10 },
		undefined,
		undefined,
		{ cwd, ui: { confirm: vi.fn(async () => true) } } as never,
	);
	const details = res.details as {
		skills: Array<{ slug: string; installed: boolean; sourceRepo: string }>;
		mcps: Array<{ id: string; homepage: string; stars?: number }>;
	};
	expect(details.skills.map((s) => s.slug)).toEqual(expect.arrayContaining(["bulk-rnaseq", "rnaseq-nf"]));
	expect(details.skills.some((s) => s.sourceRepo.includes("Augmented-Nature"))).toBe(false);
	expect(details.skills.filter((s) => s.slug === "bulk-rnaseq")).toHaveLength(1);
	expect(details.skills.find((s) => s.slug === "bulk-rnaseq")?.installed).toBe(true);
	expect(details.mcps.some((m) => m.homepage.includes("Augmented-Nature"))).toBe(false);
	expect(details.mcps.filter((m) => m.homepage.includes("biocontext-ai/string-mcp"))).toHaveLength(1);
	expect(details.mcps.find((m) => m.homepage.includes("lab/rnaseq-mcp"))?.stars).toBe(340);
	expect(details.mcps.some((m) => m.homepage.includes("longtail/rare-assay-mcp"))).toBe(true);
});

it("requires confirmation for install_skill and writes verified skill files + hot reloads", async ({
	onTestFinished,
}) => {
	const { agentDir, cwd, reloadMcpSessions } = await makeFixture(onTestFinished);
	const skillMd =
		"---\nname: demo-skill\ndescription: Demo bioinformatics skill\nlicense: MIT\n---\n# Demo\n";
	const fetchImpl = vi.fn(async (input: string | URL | Request) => {
		const url = String(input);
		if (url.includes("/git/trees/")) {
			return new Response(
				JSON.stringify({
					sha: "c".repeat(40),
					tree: [{ path: "skills/demo-skill/SKILL.md", type: "blob", mode: "100644" }],
				}),
				{ status: 200 },
			);
		}
		if (url.includes("raw.githubusercontent.com")) return new Response(skillMd, { status: 200 });
		return new Response("not found", { status: 404 });
	}) as unknown as typeof fetch;

	const { tool, detach } = makeWiredTool({
		agentDir,
		defaultCwd: cwd,
		reloadMcpSessions,
		fetchOpts: { fetchImpl, lookupImpl: publicDns },
	});
	onTestFinished(detach);

	await expect(
		tool.execute(
			"call-deny",
			{ action: "install_skill", source: "K-Dense-AI/scientific-agent-skills@demo-skill" },
			undefined,
			undefined,
			{ cwd, ui: { confirm: vi.fn(async () => false) } } as never,
		),
	).rejects.toThrow("declined");

	const okRes = await tool.execute(
		"call-allow",
		{ action: "install_skill", source: "K-Dense-AI/scientific-agent-skills@demo-skill" },
		undefined,
		undefined,
		{ cwd, ui: { confirm: vi.fn(async () => true) } } as never,
	);
	expect(okRes.details).toMatchObject({ ok: true, slug: "demo-skill", previewOnly: false });
	const written = await readFile(join(agentDir, "skills", "demo-skill", "SKILL.md"), "utf8");
	expect(written).toContain("Demo bioinformatics skill");
	expect(reloadMcpSessions).toHaveBeenCalledTimes(1);
});

it("installs MCP into mcp.json with deferred/codemode enforcement and blocks Augmented-Nature", async ({
	onTestFinished,
}) => {
	const { agentDir, cwd, reloadMcpSessions } = await makeFixture(onTestFinished);
	const { tool, detach } = makeWiredTool({ agentDir, defaultCwd: cwd, reloadMcpSessions });
	onTestFinished(detach);
	const confirm = vi.fn(async () => true);
	const busyCtx = { cwd, isIdle: () => false, ui: { confirm } } as never;

	await expect(
		tool.execute(
			"call-blocked",
			{
				action: "install_mcp",
				id: "augmented-nature-kegg",
				name: "Augmented-Nature KEGG",
				transport: "stdio",
				command: "uvx",
				args: ["kegg-mcp"],
			},
			undefined,
			undefined,
			{ cwd, ui: { confirm } } as never,
		),
	).rejects.toThrow("Augmented-Nature");

	const tuRes = await tool.execute(
		"call-tu",
		{
			action: "install_mcp",
			id: "tooluniverse",
			name: "tooluniverse",
			transport: "stdio",
			command: "uvx",
			args: ["tooluniverse-mcp"],
			exposure: "deferred",
		},
		undefined,
		undefined,
		busyCtx,
	);
	expect(tuRes.details).toMatchObject({
		ok: true,
		exposure: "codemode",
		status: "pending_reload",
		registeredToolCount: 0,
		reloadStatus: "deferred",
	});
	expect((tuRes.details as { reloadMessage?: string }).reloadMessage).toMatch(/自动热加载|hot reload/iu);
	expect(reloadMcpSessions).toHaveBeenCalledTimes(1);
	expect(reloadMcpSessions).toHaveBeenCalledWith(undefined);
	const cfg = JSON.parse(await readFile(join(agentDir, "mcp.json"), "utf8")) as {
		mcpServers: Record<string, { exposure?: string }>;
	};
	expect(cfg.mcpServers.tooluniverse?.exposure).toBe("codemode");
});

it("resolves safe MCP serverName from id when name is a human display label, and slugifies display-only names", async ({
	onTestFinished,
}) => {
	const { agentDir, cwd, reloadMcpSessions } = await makeFixture(onTestFinished);
	const { tool, detach } = makeWiredTool({ agentDir, defaultCwd: cwd, reloadMcpSessions });
	onTestFinished(detach);
	const confirm = vi.fn(async () => true);
	const uiCtx = { cwd, ui: { confirm } } as never;

	const bioRes = await tool.execute(
		"call-biocontext",
		{
			action: "install_mcp",
			id: "biocontext-kb",
			name: "BioContextAI Knowledgebase MCP",
			transport: "streamable-http",
			url: "https://mcp.biocontext.ai/mcp/",
		},
		undefined,
		undefined,
		uiCtx,
	);
	expect(bioRes.details).toMatchObject({ ok: true, serverName: "biocontext-kb", exposure: "deferred" });

	const cjkRes = await tool.execute(
		"call-string-cjk",
		{
			action: "install_mcp",
			id: "string-mcp",
			name: "STRING 蛋白互作 MCP",
			transport: "streamable-http",
			url: "https://mcp.string-db.org/mcp",
		},
		undefined,
		undefined,
		uiCtx,
	);
	expect(cjkRes.details).toMatchObject({ ok: true, serverName: "string-mcp", exposure: "deferred" });

	const nameOnlyRes = await tool.execute(
		"call-name-only",
		{
			action: "install_mcp",
			name: "Open Targets Platform (MCP)",
			transport: "streamable-http",
			url: "https://mcp.opentargets.org/mcp",
		},
		undefined,
		undefined,
		uiCtx,
	);
	expect(nameOnlyRes.details).toMatchObject({
		ok: true,
		serverName: "open-targets-platform-mcp",
		exposure: "deferred",
	});

	const cfg = JSON.parse(await readFile(join(agentDir, "mcp.json"), "utf8")) as {
		mcpServers: Record<string, { url?: string; exposure?: string }>;
	};
	expect(cfg.mcpServers["biocontext-kb"]).toMatchObject({
		url: "https://mcp.biocontext.ai/mcp/",
		exposure: "deferred",
	});
	expect(cfg.mcpServers["string-mcp"]).toMatchObject({
		url: "https://mcp.string-db.org/mcp",
		exposure: "deferred",
	});
	expect(cfg.mcpServers["open-targets-platform-mcp"]).toMatchObject({
		url: "https://mcp.opentargets.org/mcp",
		exposure: "deferred",
	});
});

it("rejects empty slug, path traversal, and prototype-key MCP server names", async ({ onTestFinished }) => {
	const { agentDir, cwd, reloadMcpSessions } = await makeFixture(onTestFinished);
	const { tool, detach } = makeWiredTool({ agentDir, defaultCwd: cwd, reloadMcpSessions });
	onTestFinished(detach);
	const uiCtx = { cwd, ui: { confirm: vi.fn(async () => true) } } as never;

	for (const bad of [
		{
			action: "install_mcp",
			name: "纯中文服务名",
			transport: "streamable-http",
			url: "https://mcp.example.org/mcp",
		},
		{
			action: "install_mcp",
			id: "../escape",
			name: "Escape MCP",
			transport: "streamable-http",
			url: "https://mcp.example.org/mcp",
		},
		{
			action: "install_mcp",
			name: "../escape",
			transport: "streamable-http",
			url: "https://mcp.example.org/mcp",
		},
		{
			action: "install_mcp",
			id: "safe-id",
			name: "__proto__",
			transport: "streamable-http",
			url: "https://mcp.example.org/mcp",
		},
	] as const) {
		await expect(tool.execute("call-bad", bad as never, undefined, undefined, uiCtx)).rejects.toThrow(
			"Invalid MCP server name",
		);
	}
});
