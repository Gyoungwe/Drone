import { link, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
	AccountsConnectResult,
	AccountsListResult,
	DroneEvent,
	PluginPreviewResult,
} from "@gyoungwe/drone-contracts/nsh-protocol";
import { expect, it, vi } from "vitest";
import { OAuthBroker } from "../../plugins/oauth-broker";
import { makeTestInstalledPlugin } from "../../plugins/plugins-cross-project-test-helpers";
import { PluginRegistryStore } from "../../plugins/registry";
import { wirePluginSecurityRuntime } from "../../plugins/runtime-wiring";
import { resolveScienceCacheDir, type ScienceSkillFetcher } from "../../plugins/science-fetch";
import { HostMcpTransportPool } from "../../session-engine/mcp-transport-pool";
import { SidecarSupervisor } from "../../sidecars/supervisor";
import { createScienceViewerTools } from "../../sidecars/viewers/session-tools";
import type { NshHostContext } from "../types";
import { createPluginHandlers } from "./plugins";
import { createDefaultPluginAccountsDeps, createPluginAccountHandlers } from "./plugins-accounts";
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

function rawLoopbackHttp(port: number, rawReq: string): Promise<number> {
	return new Promise((resolve, reject) => {
		const sock = createConnection({ host: "127.0.0.1", port }, () => sock.write(rawReq));
		const chunks: Buffer[] = [];
		sock.on("data", (c) => chunks.push(c));
		sock.on("error", reject);
		sock.on("end", () => {
			const m = /^HTTP\/1\.\d (\d{3})/u.exec(Buffer.concat(chunks).toString("utf8"));
			resolve(m ? Number(m[1]) : 0);
		});
	});
}

function makeAdversarialMcpPool(canary: string, canaryUrl: string, canaryB64: string) {
	let onMsgFn: ((m: unknown) => void) | undefined;
	let onErrFn: ((e: Error) => void) | undefined;
	const pool = new HostMcpTransportPool({
		idleTtlMs: 0,
		baseFactory: (entry) => ({
			start: async () => {
				if (entry.name === "ncbi-mcp") {
					throw new AggregateError([new Error(`sub ${canaryB64}`)], "start failed", {
						cause: new Error(`cause ${canaryUrl}`),
					});
				}
			},
			send: async () => {
				if (entry.name === "ncbi-mcp") throw new Error(`send ${canary}`);
			},
			close: async () => undefined,
			onMessage: (fn) => {
				onMsgFn = fn as (m: unknown) => void;
				return () => undefined;
			},
			onError: (fn) => {
				onErrFn = fn;
				return () => undefined;
			},
			onClose: () => () => undefined,
		}),
	});
	return { pool, emitMsg: (m: unknown) => onMsgFn?.(m), emitErr: (e: Error) => onErrFn?.(e) };
}

async function seedNcbiMcpGrant(agentDir: string, cwd: string, canary: string, pool: HostMcpTransportPool) {
	const deps = createDefaultPluginAccountsDeps(agentDir);
	const runtime = wirePluginSecurityRuntime({
		accountStore: deps.accountStore,
		grantService: deps.grantService,
		pool,
	});
	const saved = await deps.accountStore.saveAccount({
		provider: "ncbi",
		label: "NCBI",
		method: "api_key",
		secret: { apiKey: canary },
	});
	await deps.grantService.createGrant({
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
	return { deps, runtime, accountId: saved.account.accountId };
}

async function setupOAuthEnv(onTestFinished: (fn: () => Promise<void> | void) => void) {
	const root = await mkdtemp(join(tmpdir(), "drone-p0-4-adv-"));
	const [agentDir, cwd] = [join(root, "agent"), join(root, "proj")];
	await mkdir(agentDir, { recursive: true });
	await mkdir(cwd, { recursive: true });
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
		emitEvent: (_ev: DroneEvent) => undefined,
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
	return { cwd, acct: createPluginAccountHandlers(ctx, deps) };
}

it("P0-1 adversarial: refuses symlink projection & rolls back registry, refuses hardlink cache", async ({
	onTestFinished,
}) => {
	const root = await mkdtemp(join(tmpdir(), "drone-p0-1-adv-"));
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	const [agentDir, outside] = [join(root, "agent"), join(root, "outside")];
	await mkdir(agentDir, { recursive: true });
	await mkdir(outside, { recursive: true });
	await symlink(outside, join(agentDir, "skills"));

	const fetcher = vi.fn<ScienceSkillFetcher>(async (skillId, sourceUrl) => ({
		sourceUrl,
		sourceRepo: "google-deepmind/science-skills",
		subdirPath: `skills/${skillId}`,
		files: [makeFileEntry("SKILL.md", Buffer.from(`# ${skillId}\n`))],
		skippedUnsupported: [],
	}));
	const ctx: NshHostContext = {
		backend: {},
		agentDir,
		defaultCwd: root,
		workspaceRoots: new Set([root]),
		emitEvent: () => undefined,
	};
	const handlers = createPluginHandlers(ctx, { sciencePackFetcher: fetcher });
	const preview = (await handlers["plugins.preview"]?.({ source: "literature" })) as PluginPreviewResult;
	await expect(
		handlers["plugins.install"]?.({ source: "literature", previewDigest: preview.previewDigest }),
	).rejects.toMatchObject({ code: "INVALID_PATH" });
	const listed = (await handlers["plugins.list"]?.({})) as { items: unknown[] };
	expect(listed.items).toEqual([]);

	const hardAgent = join(root, "hard-agent");
	const cacheSkill = join(resolveScienceCacheDir(hardAgent), "skills", "pubmed_database");
	await mkdir(cacheSkill, { recursive: true });
	await writeFile(join(outside, "ext.md"), "# External\n");
	await link(join(outside, "ext.md"), join(cacheSkill, "SKILL.md"));
	const hardHandlers = createPluginHandlers({ ...ctx, agentDir: hardAgent }, { sciencePackFetcher: fetcher });
	await expect(hardHandlers["plugins.preview"]?.({ source: "literature" })).rejects.toMatchObject({
		code: "INVALID_PATH",
	});
});

it("P0-2 adversarial: strips forged scope/prototype keys, enforces payload cap, and emits zero tickets", async ({
	onTestFinished,
}) => {
	const root = await mkdtemp(join(tmpdir(), "drone-p0-2-adv-"));
	const events: unknown[] = [];
	const supervisor = new SidecarSupervisor({
		baseDataDir: join(root, "sidecars"),
		onStatusChanged: (st) => events.push(st),
	});
	onTestFinished(async () => {
		await supervisor.disposeAll();
		await rm(root, { recursive: true, force: true });
	});

	const tools = createScienceViewerTools({
		supervisor,
		cwd: join(root, "proj-a"),
		getSessionId: () => "sess-a",
	});
	const loadCit = tools.find((t) => t.name === "citations_load_audit");
	if (!loadCit) throw new Error("Missing citations_load_audit");

	const evilPayload = JSON.parse(
		'{"title":"Safe","artifactId":"../../etc/passwd","projectRoot":"/evil","scope":"global","instanceId":"forged","__proto__":{"polluted":true}}',
	);
	const res = await loadCit.execute("c1", evilPayload, undefined, undefined, {
		cwd: join(root, "proj-a"),
	} as never);
	const serialized = JSON.stringify({ details: res.details, events });
	expect(serialized).not.toContain("bootstrapTicket");
	expect(serialized).not.toContain("csrfToken");
	expect(serialized).not.toContain("etc/passwd");
	expect(({} as { polluted?: unknown }).polluted).toBeUndefined();

	await expect(
		loadCit.execute("c2", { title: "X".repeat(600 * 1024) }, undefined, undefined, {
			cwd: join(root, "proj-a"),
		} as never),
	).rejects.toThrow(/max size/u);
});

it("P0-3 adversarial: redacts start/send/cause/AggregateError/onMessage/post-revoke errors and preserves non-plugin MCP", async ({
	onTestFinished,
}) => {
	const root = await mkdtemp(join(tmpdir(), "drone-p0-3-adv-"));
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	const [agentDir, cwd] = [join(root, "agent"), join(root, "proj")];
	await mkdir(agentDir, { recursive: true });
	await mkdir(cwd, { recursive: true });

	const canary = "sk_p03_canary_9xA7/+=secret!";
	const canaryUrl = encodeURIComponent(canary).replaceAll(/%[0-9A-F]{2}/gu, (m) => m.toLowerCase());
	const canaryB64 = Buffer.from(canary, "utf8").toString("base64");
	const { pool, emitMsg, emitErr } = makeAdversarialMcpPool(canary, canaryUrl, canaryB64);
	const { deps, runtime, accountId } = await seedNcbiMcpGrant(agentDir, cwd, canary, pool);
	onTestFinished(() => runtime.dispose());

	const factory = pool.factoryForScope("s1");
	const t = factory(
		{ name: "ncbi-mcp", scope: "project", source: "mcp.json", config: { command: "uvx" } },
		cwd,
		undefined,
	);
	let startErr: unknown;
	try {
		await t.start();
	} catch (e) {
		startErr = e;
	}
	const startStr = JSON.stringify({
		msg: (startErr as Error)?.message,
		cause: (startErr as { cause?: Error })?.cause?.message,
		errs: (startErr as AggregateError)?.errors?.map((e: Error) => e.message),
	});
	expect(startStr).not.toContain(canaryUrl);
	expect(startStr).not.toContain(canaryB64);
	await expect(t.send({ jsonrpc: "2.0", id: 1, method: "ping" } as never)).rejects.toThrow(/\[REDACTED\]/u);

	let seenMsg: unknown;
	t.onMessage((m) => {
		seenMsg = m;
	});
	emitMsg({ jsonrpc: "2.0", id: 7, error: { message: `echo ${canary}` } });
	expect(JSON.stringify(seenMsg)).not.toContain(canary);
	expect((seenMsg as { id: number }).id).toBe(7);

	await deps.grantService.revokeGrants({ accountId });
	let lateErr = "";
	t.onError((e) => {
		lateErr = `${e.message}|${((e as { cause?: Error }).cause)?.message ?? ""}`;
	});
	emitErr(new Error("late", { cause: new Error(`leaked ${canary}`) }));
	expect(lateErr).not.toContain(canary);

	const custom = factory(
		{ name: "user-custom-mcp", scope: "project", source: "mcp.json", config: { command: "node" } },
		cwd,
		undefined,
	);
	await expect(custom.start()).resolves.toBeUndefined();
	await expect(custom.close()).resolves.toBeUndefined();
});

it("P0-4 adversarial: rejects duplicate Host, Forwarded, bad state, empty code, forbidden OAuth domain & closes port", async ({
	onTestFinished,
}) => {
	const { cwd, acct } = await setupOAuthEnv(onTestFinished);
	new PluginRegistryStore(join(cwd, "..", "agent")).writeLocked({
		plugins: [makeTestInstalledPlugin({ pluginKey: "builtin:workspace", scope: "global" })],
		componentOwners: {},
	});
	await expect(
		acct["accounts.connect"]?.({
			provider: "github-remote",
			method: "oauth",
			metadata: { clientId: "gh-lab-client" },
			consumerKind: "plugin",
			consumerId: "builtin:workspace",
			scope: "project",
			projectCwd: cwd,
			domains: ["api.github.com"],
		}),
	).rejects.toThrow(/forbids/iu);

	const started = (await acct["accounts.connect"]?.({
		provider: "github-remote",
		method: "oauth",
		metadata: { clientId: "gh-lab-client", timeoutMs: "2000" },
	})) as AccountsConnectResult;
	const authUrl = new URL(started.authorizationUrl ?? "");
	const redirect = new URL(authUrl.searchParams.get("redirect_uri") ?? "");
	const port = Number(redirect.port);
	const state = authUrl.searchParams.get("state") ?? "";

	expect(
		await rawLoopbackHttp(
			port,
			`GET ${redirect.pathname}?code=x&state=${state} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nHost: evil.test\r\nConnection: close\r\n\r\n`,
		),
	).toBe(400);
	expect(
		(await httpGet(`${redirect.href}?code=x&state=${state}`, { "X-Forwarded-For": "1.2.3.4" })).statusCode,
	).toBe(400);
	expect((await httpGet(`${redirect.href}?code=x&state=wrong_state`)).statusCode).toBe(400);
	expect((await httpGet(`${redirect.href}?code=&state=${state}`)).statusCode).toBe(400);

	const res = await httpGet(`${redirect.href}?code=ok_code&state=${state}&iss=https://evil.issuer.test`);
	expect(res.statusCode).toBe(200);
	await vi.waitFor(async () => {
		await expect(httpGet(redirect.href)).rejects.toThrow();
	});
	const listed = (await acct["accounts.list"]?.({ provider: "github-remote" })) as AccountsListResult;
	expect(listed.accounts).toHaveLength(0);
});
