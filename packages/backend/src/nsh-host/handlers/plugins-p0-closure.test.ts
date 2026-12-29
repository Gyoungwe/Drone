import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { McpTransport } from "@earendil-works/pi-mcp";
import type {
	AccountsConnectResult,
	AccountsListResult,
	DroneEvent,
	PluginDetailDto,
	PluginPreviewResult,
	PluginsInstallResult,
	PluginsReadSkillDocResult,
} from "@gyoungwe/drone-contracts/nsh-protocol";
import { expect, it, vi } from "vitest";
import { OAuthBroker } from "../../plugins/oauth-broker";
import { makeTestInstalledPlugin } from "../../plugins/plugins-cross-project-test-helpers";
import { PluginRegistryStore } from "../../plugins/registry";
import { wirePluginSecurityRuntime } from "../../plugins/runtime-wiring";
import type { ScienceSkillFetcher } from "../../plugins/science-fetch";
import { HostMcpTransportPool } from "../../session-engine/mcp-transport-pool";
import type { McpServerEntry } from "../../session-engine/sdk";
import { SidecarSupervisor } from "../../sidecars/supervisor";
import { createScienceViewerTools } from "../../sidecars/viewers/session-tools";
import type { NshHostContext } from "../types";
import { createPluginHandlers } from "./plugins";
import {
	createDefaultPluginAccountsDeps,
	createPluginAccountHandlers,
	createPluginAccountResolver,
} from "./plugins-accounts";
import { makeFileEntry } from "./skills-fetch";

function httpGet(urlStr: string, headers?: Record<string, string>) {
	const u = new URL(urlStr);
	return new Promise<{ statusCode: number; body: string }>((resolve, reject) => {
		const req = httpRequest(
			{
				host: u.hostname,
				port: Number(u.port),
				path: u.pathname + u.search,
				method: "GET",
				headers: { Host: u.host, ...headers },
			},
			(res) => {
				const chunks: Buffer[] = [];
				res.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
				res.on("end", () =>
					resolve({ statusCode: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }),
				);
			},
		);
		req.on("error", reject);
		req.end();
	});
}

it("P0-1: fetches/caches builtin science pack, projects skills, reads SKILL.md, and protects unmanaged user skills", async ({
	onTestFinished,
}) => {
	const root = await mkdtemp(join(tmpdir(), "drone-p0-1-"));
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	const agentDir = join(root, "agent");
	const cwd = join(root, "project");
	await mkdir(join(agentDir, "skills", "pubmed_database"), { recursive: true });
	await mkdir(cwd, { recursive: true });
	// Pre-existing unmanaged user skill that MUST NOT be overwritten or deleted!
	await writeFile(join(agentDir, "skills", "pubmed_database", "SKILL.md"), "# User Custom PubMed\n");

	const fetcher = vi.fn<ScienceSkillFetcher>(async (skillId, sourceUrl) => ({
		sourceUrl,
		sourceRepo: "google-deepmind/science-skills",
		subdirPath: `skills/${skillId}`,
		files: [makeFileEntry("SKILL.md", Buffer.from(`# Official ${skillId}\nVerified content.\n`))],
		skippedUnsupported: [],
	}));

	const ctx: NshHostContext = {
		backend: {},
		agentDir,
		defaultCwd: cwd,
		workspaceRoots: new Set([root]),
		emitEvent: () => undefined,
	};
	const handlers = createPluginHandlers(ctx, { sciencePackFetcher: fetcher });
	const preview = (await handlers["plugins.preview"]?.({ source: "literature" })) as PluginPreviewResult;
	const installed = (await handlers["plugins.install"]?.({
		source: "literature",
		previewDigest: preview.previewDigest,
	})) as PluginsInstallResult;

	// Fetcher called once per skill (9 skills); install hit cache!
	expect(fetcher).toHaveBeenCalledTimes(9);
	// Managed skill projected to <agentDir>/skills/<id>/SKILL.md
	expect(await readFile(join(agentDir, "skills", "literature_search_arxiv", "SKILL.md"), "utf8")).toContain(
		"# Official literature_search_arxiv",
	);
	// Unmanaged user skill preserved untouched
	expect(await readFile(join(agentDir, "skills", "pubmed_database", "SKILL.md"), "utf8")).toBe(
		"# User Custom PubMed\n",
	);
	// plugins.readSkillDoc reads real SKILL.md from installed revision
	const doc = (await handlers["plugins.readSkillDoc"]?.({
		pluginKey: "builtin:literature",
		skillId: "literature_search_arxiv",
	})) as PluginsReadSkillDocResult;
	expect(doc.content).toContain("Verified content.");

	// Uninstall cleans managed projection, preserves user skill
	await handlers["plugins.remove"]?.({ installId: installed.installId });
	expect(existsSync(join(agentDir, "skills", "literature_search_arxiv"))).toBe(false);
	expect(await readFile(join(agentDir, "skills", "pubmed_database", "SKILL.md"), "utf8")).toBe(
		"# User Custom PubMed\n",
	);
});

it("P0-2: session viewer tools update shared SidecarSupervisor live and isolate cross-project callerScope", async ({
	onTestFinished,
}) => {
	const root = await mkdtemp(join(tmpdir(), "drone-p0-2-"));
	const supervisor = new SidecarSupervisor({ baseDataDir: join(root, "sidecars") });
	onTestFinished(async () => {
		await supervisor.disposeAll();
		await rm(root, { recursive: true, force: true });
	});

	const toolsA = createScienceViewerTools({
		supervisor,
		cwd: join(root, "proj-a"),
		getSessionId: () => "sess-a",
	});
	const toolsB = createScienceViewerTools({
		supervisor,
		cwd: join(root, "proj-b"),
		getSessionId: () => "sess-b",
	});
	const loadA = toolsA.find((t) => t.name === "citations_load_audit");
	const stateB = toolsB.find((t) => t.name === "citations_get_state");
	const openDatasetA = toolsA.find((t) => t.name === "dataset_open_run");
	if (!loadA || !stateB || !openDatasetA) throw new Error("Missing viewer tools");

	const fakeCtx = { cwd: join(root, "proj-a") } as never;
	const loadRes = await loadA.execute(
		"call-1",
		{
			title: "Proj A Audit",
			claims: [{ id: "c1", claimText: "Alpha", verdict: "supported", locator: "p.2" }],
		},
		undefined,
		undefined,
		fakeCtx,
	);
	expect((loadRes.details as { ok: boolean }).ok).toBe(true);

	// Even if Project B passes projectCwd=proj-a in tool args, scope override is stripped & isolated!
	const resB = await stateB.execute("call-2", { projectCwd: join(root, "proj-a") }, undefined, undefined, {
		cwd: join(root, "proj-b"),
	} as never);
	expect((resB.details as { data: { claims: unknown[] } }).data.claims).toEqual([]);

	const dsRes = await openDatasetA.execute(
		"call-3",
		{ runId: "ds-1", columns: ["gene"], rows: [{ id: "r1", values: { gene: "TP53" } }] },
		undefined,
		undefined,
		fakeCtx,
	);
	expect((dsRes.details as { ok: boolean; data: { runId: string } }).data.runId).toBe("ds-1");
});

function makeMockTransportPool() {
	const closed = vi.fn(async () => undefined);
	const capturedEntries: McpServerEntry[] = [];
	const errorListeners: Array<(err: Error) => void> = [];
	const pool = new HostMcpTransportPool({
		idleTtlMs: 0,
		baseFactory: (entry) => {
			capturedEntries.push(entry);
			return {
				start: async () => undefined,
				send: async () => undefined,
				close: closed,
				onMessage: () => () => undefined,
				onError: (fn) => {
					errorListeners.push(fn);
					return () => undefined;
				},
				onClose: () => () => undefined,
			} satisfies McpTransport;
		},
	});
	return { pool, closed, capturedEntries, errorListeners };
}

it("P0-3: HostMcpTransportPool injects active grant, blocks paused_domain_drift, and disposes on revoke", async ({
	onTestFinished,
}) => {
	const root = await mkdtemp(join(tmpdir(), "drone-p0-3-"));
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	const [agentDir, cwd] = [join(root, "agent"), join(root, "proj")];
	await mkdir(agentDir, { recursive: true });
	await mkdir(cwd, { recursive: true });

	const deps = createDefaultPluginAccountsDeps(agentDir);
	const { pool, closed, capturedEntries, errorListeners } = makeMockTransportPool();
	const runtime = wirePluginSecurityRuntime({
		accountStore: deps.accountStore,
		grantService: deps.grantService,
		pool,
	});
	onTestFinished(() => runtime.dispose());

	const saved = await deps.accountStore.saveAccount({
		provider: "ncbi",
		label: "NCBI",
		method: "api_key",
		secret: { apiKey: "canary_secret_xyz_987654" },
	});
	const grant = await deps.grantService.createGrant({
		accountId: saved.account.accountId,
		provider: "ncbi",
		consumerKind: "mcp_server",
		consumerId: "ncbi-mcp",
		scope: "project",
		projectCwd: cwd,
		domains: ["eutils.ncbi.nlm.nih.gov"],
		delivery: "env",
		envKeys: ["NCBI_API_KEY"],
	});
	await runtime.warmAccount(saved.account.accountId);

	const mcpEntry: McpServerEntry = {
		name: "ncbi-mcp",
		scope: "project",
		source: join(cwd, ".pi", "mcp.json"),
		config: { command: "uvx", args: ["ncbi"], exposure: "deferred" },
	};
	const factory = pool.factoryForScope("sess-1");
	const transport = factory(mcpEntry, cwd, undefined);
	const capturedCfg = capturedEntries[0]?.config;
	expect(capturedCfg && "env" in capturedCfg ? capturedCfg.env?.NCBI_API_KEY : undefined).toBe(
		"canary_secret_xyz_987654",
	);

	const seenErrors: string[] = [];
	transport.onError((e) => seenErrors.push(e.message));
	for (const fn of errorListeners) fn(new Error("upstream failed with canary_secret_xyz_987654"));
	expect(seenErrors[0]).not.toContain("canary_secret_xyz_987654");

	await deps.grantService.checkDeclarationAndFreeze(grant.grantId, {
		scope: "project",
		domains: ["eutils.ncbi.nlm.nih.gov", "api.ncbi.nlm.nih.gov"],
		delivery: "env",
		envKeys: ["NCBI_API_KEY"],
	});
	await new Promise((r) => setTimeout(r, 20));
	expect(closed).toHaveBeenCalledTimes(1);
	expect(() => factory(mcpEntry, cwd, undefined)).toThrow(/paused_domain_drift/u);
});

async function setupOAuthTestEnv(onTestFinished: (fn: () => Promise<void> | void) => void) {
	const root = await mkdtemp(join(tmpdir(), "drone-p0-4-"));
	const [agentDir, cwd] = [join(root, "agent"), join(root, "proj")];
	await mkdir(agentDir, { recursive: true });
	await mkdir(cwd, { recursive: true });
	const events: DroneEvent[] = [];
	const closeHooks: Array<() => void> = [];
	onTestFinished(async () => {
		for (const fn of closeHooks) fn();
		await rm(root, { recursive: true, force: true });
	});
	const ctx: NshHostContext = {
		backend: {},
		agentDir,
		defaultCwd: cwd,
		workspaceRoots: new Set([root]),
		emitEvent: (ev) => events.push(ev),
		onClose: (fn) => closeHooks.push(fn),
	};
	const base = createDefaultPluginAccountsDeps(agentDir);
	const mockFetch = vi.fn(
		async () =>
			new Response(JSON.stringify({ access_token: "oauth_tok_real_1234", sub: "u1" }), { status: 200 }),
	);
	const deps = {
		...base,
		oauthBroker: new OAuthBroker({
			accountStore: base.accountStore,
			grantService: base.grantService,
			fetchImpl: mockFetch as unknown as typeof fetch,
		}),
	};
	return {
		cwd,
		deps,
		acct: createPluginAccountHandlers(ctx, deps),
		plugins: createPluginHandlers(ctx, { accountResolver: createPluginAccountResolver(agentDir, deps) }),
	};
}

it("P0-4: real OAuth loopback completes token exchange + Grant and surfaces real driftDiff", async ({
	onTestFinished,
}) => {
	const { cwd, deps, acct, plugins } = await setupOAuthTestEnv(onTestFinished);
	new PluginRegistryStore(join(cwd, "..", "agent")).writeLocked({
		plugins: [makeTestInstalledPlugin({ pluginKey: "builtin:workspace", scope: "global" })],
		componentOwners: {},
	});
	await expect(
		acct["accounts.connect"]?.({ provider: "github-remote", method: "oauth" }),
	).rejects.toMatchObject({ code: "OAUTH_CLIENT_NOT_CONFIGURED" });

	const started = (await acct["accounts.connect"]?.({
		provider: "github-remote",
		label: "GitHub Lab",
		method: "oauth",
		metadata: { clientId: "gh-lab-client" },
		consumerKind: "plugin",
		consumerId: "builtin:workspace",
		scope: "project",
		projectCwd: cwd,
	})) as AccountsConnectResult;
	expect(started.authorizationUrl).toContain("redirect_uri=http%3A%2F%2F127.0.0.1%3A");
	const authUrl = new URL(started.authorizationUrl ?? "");
	const cbRes = await httpGet(
		`${authUrl.searchParams.get("redirect_uri") ?? ""}?code=auth_code_99&state=${encodeURIComponent(authUrl.searchParams.get("state") ?? "")}`,
	);
	expect(cbRes.statusCode).toBe(200);
	await vi.waitFor(async () => {
		const listed = (await acct["accounts.list"]?.({ provider: "github-remote", cwd })) as AccountsListResult;
		expect(listed.accounts).toHaveLength(1);
		expect(listed.grants).toHaveLength(1);
	});

	const listedBefore = (await acct["accounts.list"]?.({
		provider: "github-remote",
		cwd,
	})) as AccountsListResult;
	await deps.grantService.checkDeclarationAndFreeze(listedBefore.grants[0]?.grantId ?? "", {
		scope: "project",
		domains: ["api.githubcopilot.com", "evil-extra.example.org"],
		delivery: "bearer",
		envKeys: [],
	});
	const detail = (await plugins["plugins.getDetail"]?.({
		pluginKey: "builtin:workspace",
		cwd,
	})) as PluginDetailDto;
	expect(detail.availability.accountStatus).toBe("paused_drift");
	expect(detail.grants[0]?.driftDiff?.addedDomains).toEqual(["evil-extra.example.org"]);
});
