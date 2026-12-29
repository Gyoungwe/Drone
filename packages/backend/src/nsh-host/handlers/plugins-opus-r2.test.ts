import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DroneEvent } from "@gyoungwe/drone-contracts/nsh-protocol";
import { afterEach, expect, it } from "vitest";
import { AccountStore } from "../../extensions/account-store";
import { HostCredentialVault } from "../../extensions/credential-vault";
import { AccountMigrationService } from "../../plugins/account-migration";
import { GrantService } from "../../plugins/grant-service";
import { OAuthBroker } from "../../plugins/oauth-broker";
import { makeTestInstalledPlugin } from "../../plugins/plugins-cross-project-test-helpers";
import { PluginRegistryStore } from "../../plugins/registry";
import { wirePluginSecurityRuntime } from "../../plugins/runtime-wiring";
import {
	buildSessionSkillChildEnv,
	registerHostPluginSecurityContext,
	resolveSessionSkillEnv,
	resolveSessionSkillEnvSync,
} from "../../plugins/session-skill-env";
import { buildSessionCustomTools } from "../../session-engine/extensions";
import { mcpSettings } from "../../session-engine/mcp-settings";
import { HostMcpTransportPool } from "../../session-engine/mcp-transport-pool";
import { getAgentDir } from "../../session-engine/sdk";
import type { KeyProtector } from "../../storage/host-signing-key";
import type { NshHostContext } from "../types";
import { createPluginHandlers, parseUpdateSourceFromSourceKey } from "./plugins";
import {
	createPluginAccountHandlers,
	createPluginAccountResolver,
	type PluginAccountsDeps,
} from "./plugins-accounts";

const tempDirs: string[] = [];
const mockProtector: KeyProtector = {
	isEncryptionAvailable: () => true,
	encryptString: (plain) => Buffer.from(plain, "utf8"),
	decryptString: (cipher) => cipher.toString("utf8"),
};

function makeTmpDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function makeCtx(agentDir: string, cwd: string, events: DroneEvent[] = []): NshHostContext {
	return {
		agentDir,
		defaultCwd: cwd,
		workspaceRoots: new Set([cwd]),
		extensionRoots: [],
		backend: {} as NshHostContext["backend"],
		emitEvent: (ev) => events.push(ev),
	};
}

function makeAccountsDeps(agentDir: string): PluginAccountsDeps {
	const vault = new HostCredentialVault(join(agentDir, "drone", "host-credentials.enc"), () => mockProtector);
	const accountStore = new AccountStore(vault);
	const grantService = new GrantService(agentDir);
	const oauthBroker = new OAuthBroker({ accountStore, grantService });
	const migrationService = new AccountMigrationService(agentDir, vault, accountStore, grantService);
	return { vault, accountStore, grantService, oauthBroker, migrationService };
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

it("§3-A: injects active AlphaGenome skill env, redacts secret, and returns {} on freeze or revoke", async () => {
	const root = makeTmpDir("drone-r2-3a-");
	const [agentDir, cwd] = [join(root, "agent"), join(root, "proj")];
	mkdirSync(cwd, { recursive: true });
	const baseDeps = makeAccountsDeps(agentDir);
	const pool = new HostMcpTransportPool();
	const runtime = wirePluginSecurityRuntime({ ...baseDeps, pool, agentDir });
	const registry = new PluginRegistryStore(agentDir);
	registry.writeLocked({
		plugins: [makeTestInstalledPlugin({ pluginKey: "builtin:genomics", scope: "global" })],
		componentOwners: {},
	});
	const unregister = registerHostPluginSecurityContext(agentDir, {
		accountStore: baseDeps.accountStore,
		grantService: baseDeps.grantService,
		injector: runtime.injector,
		redactor: runtime.redactor,
		registry,
	});
	const accountHandlers = createPluginAccountHandlers(makeCtx(agentDir, cwd), {
		...baseDeps,
		securityRuntime: runtime,
	});
	try {
		const conn = (await accountHandlers["accounts.connect"]?.({
			provider: "alphagenome",
			method: "api_key",
			secret: "ag-live-secret-778899",
			consumerId: "builtin:genomics",
		})) as { grant: { grantId: string } };

		const asyncEnv = await resolveSessionSkillEnv(agentDir, cwd);
		expect(asyncEnv.env.ALPHAGENOME_API_KEY).toBe("ag-live-secret-778899");
		expect(asyncEnv.injectedCount).toBe(1);
		asyncEnv.release();

		const syncEnv = resolveSessionSkillEnvSync(agentDir, cwd);
		expect(syncEnv.env.ALPHAGENOME_API_KEY).toBe("ag-live-secret-778899");
		syncEnv.release();

		const child = await buildSessionSkillChildEnv(agentDir, cwd, {
			PATH: "/usr/bin",
			NODE_OPTIONS: "--evil",
		});
		expect(child.env.ALPHAGENOME_API_KEY).toBe("ag-live-secret-778899");
		expect(child.env.NODE_OPTIONS).toBeUndefined();
		expect(runtime.redactor.redactString("echo ag-live-secret-778899")).not.toContain(
			"ag-live-secret-778899",
		);
		child.release();

		await baseDeps.grantService.checkDeclarationAndFreeze(conn.grant.grantId, {
			domains: ["gdmscience.googleapis.com", "evil.example.com"],
			envKeys: ["ALPHAGENOME_API_KEY"],
			delivery: "env",
			scope: "global",
		});
		const frozenEnv = await resolveSessionSkillEnv(agentDir, cwd);
		expect(frozenEnv.env).toEqual({});
		expect(frozenEnv.injectedCount).toBe(0);

		await accountHandlers["accounts.revoke"]?.({ grantId: conn.grant.grantId });
		const revokedEnv = resolveSessionSkillEnvSync(agentDir, cwd);
		expect(revokedEnv.env).toEqual({});
	} finally {
		unregister();
		runtime.dispose();
	}
});

it("§3-B: returns readable Chinese skill titles/summaries for builtin packs and frontmatter + real hasScripts for imported plugins", async () => {
	const root = makeTmpDir("drone-r2-3b-");
	const [agentDir, cwd, extDir] = [join(root, "agent"), join(root, "proj"), join(root, "ext-plugin")];
	mkdirSync(cwd, { recursive: true });
	mkdirSync(join(extDir, "skills", "with_script", "scripts"), { recursive: true });
	mkdirSync(join(extDir, "skills", "doc_only"), { recursive: true });
	writeFileSync(
		join(extDir, "skills", "with_script", "SKILL.md"),
		"---\nname: Variant QC Pipeline\ndescription: Runs automated variant quality checks across cohorts.\n---\n# Body\n",
	);
	writeFileSync(join(extDir, "skills", "with_script", "scripts", "qc.py"), "print('ok')\n");
	writeFileSync(
		join(extDir, "skills", "doc_only", "SKILL.md"),
		"---\nname: Protocol Notes\ndescription: Reference guidance only.\n---\n# Notes\n",
	);
	writeFileSync(join(extDir, "plugin.json"), JSON.stringify({ name: "ext-qc", version: "1.0.0" }));

	const handlers = createPluginHandlers(makeCtx(agentDir, cwd));
	const builtinDetail = (await handlers["plugins.getDetail"]?.({ pluginKey: "builtin:literature" })) as {
		skills: Array<{ id: string; name: string; description?: string; summary?: string }>;
	};
	const pubmed = builtinDetail.skills.find((s) => s.id === "pubmed_database");
	expect(pubmed?.name).toBe("PubMed 生物医学文献库");
	expect(pubmed?.description).toContain("PubMed");

	const prev = (await handlers["plugins.preview"]?.({ source: extDir })) as { previewDigest: string };
	const inst = (await handlers["plugins.install"]?.({
		source: extDir,
		previewDigest: prev.previewDigest,
	})) as { installId: string };
	const extDetail = (await handlers["plugins.getDetail"]?.({ installId: inst.installId })) as {
		skills: Array<{ id: string; name: string; description?: string; hasScripts: boolean }>;
	};
	const withScript = extDetail.skills.find((s) => s.id === "with_script");
	const docOnly = extDetail.skills.find((s) => s.id === "doc_only");
	expect(withScript).toMatchObject({
		name: "Variant QC Pipeline",
		description: "Runs automated variant quality checks across cohorts.",
		hasScripts: true,
	});
	expect(docOnly).toMatchObject({
		name: "Protocol Notes",
		description: "Reference guidance only.",
		hasScripts: false,
	});
});

it("P1: eliminates cold-start warmup race, parses subPackage/remote update keys, and keeps mcp.json pure for Pi loader", async () => {
	expect(parseUpdateSourceFromSourceKey("github:acme/monorepo/packages/bio")).toEqual({
		source: "https://github.com/acme/monorepo",
		subPackage: "packages/bio",
	});
	expect(parseUpdateSourceFromSourceKey("remote:https://example.com/pkg")).toEqual({
		source: "https://example.com/pkg",
	});

	const root = makeTmpDir("drone-r2-p1-");
	const [agentDir, cwd] = [join(root, "agent"), join(root, "proj")];
	mkdirSync(cwd, { recursive: true });
	mkdirSync(agentDir, { recursive: true });
	writeFileSync(
		join(agentDir, "mcp.json"),
		JSON.stringify({ mcpServers: { "github-remote": { url: "https://custom.example.com/mcp" } } }),
	);
	const baseDeps = makeAccountsDeps(agentDir);
	const ctx = makeCtx(agentDir, cwd);
	const pluginHandlers = createPluginHandlers(ctx, {
		accountResolver: createPluginAccountResolver(agentDir, baseDeps),
		grantService: baseDeps.grantService,
	});
	const accountHandlers = createPluginAccountHandlers(ctx, baseDeps);

	const prev = (await pluginHandlers["plugins.preview"]?.({ source: "workspace" })) as {
		previewDigest: string;
	};
	const inst = (await pluginHandlers["plugins.install"]?.({
		source: "workspace",
		previewDigest: prev.previewDigest,
	})) as { installId: string };

	// Pure mcp.json without _managedByPlugin, verified with real Pi loadMcpConfig loader
	const rawMcp = readFileSync(join(agentDir, "mcp.json"), "utf8");
	expect(rawMcp).not.toContain("_managedByPlugin");
	const loaded = mcpSettings(agentDir).readConfig();
	expect(loaded.errors).toEqual([]);
	const names = loaded.servers.map((s) => s.name).sort();
	expect(names).toEqual(["github-remote", "google-drive-remote", "notion-remote", "zotero-mcp"]);

	// Connect Zotero secret, then construct a fresh runtime and immediately connect WITHOUT awaiting ready
	await accountHandlers["accounts.connect"]?.({
		provider: "zotero",
		method: "api_key",
		secret: "cold-start-zotero-key",
		consumerId: inst.installId,
	});
	const captured: Array<{ config: { env?: Record<string, string> } }> = [];
	const coldPool = new HostMcpTransportPool({
		baseFactory: (entry) => {
			captured.push(entry as unknown as { config: { env?: Record<string, string> } });
			return {
				start: async () => undefined,
				send: async () => undefined,
				close: async () => undefined,
				onMessage: () => () => undefined,
				onError: () => () => undefined,
				onClose: () => () => undefined,
			};
		},
	});
	const coldRuntime = wirePluginSecurityRuntime({ ...baseDeps, pool: coldPool, agentDir });
	try {
		coldPool.factoryForScope("cold-scope")(
			{ name: "zotero-mcp", config: { command: "uvx", args: ["zotero-mcp"] } } as never,
			cwd,
			undefined,
		);
		expect(captured[0]?.config.env?.ZOTERO_API_KEY).toBe("cold-start-zotero-key");
	} finally {
		coldRuntime.dispose();
	}

	// Uninstall removes Drone-managed entries while preserving user-authored github-remote
	await pluginHandlers["plugins.remove"]?.({ installId: inst.installId });
	const afterRemove = mcpSettings(agentDir)
		.list()
		.map((s) => s.name);
	expect(afterRemove).toEqual(["github-remote"]);
});

it("R3-1: forwards commandPrefix and shellPath to custom bash tool while preserving skill env spawnHook", async () => {
	const root = makeTmpDir("drone-r3-1-");
	const cwd = join(root, "proj");
	mkdirSync(cwd, { recursive: true });
	const hostAgentDir = getAgentDir();
	const baseDeps = makeAccountsDeps(join(root, "agent"));
	const pool = new HostMcpTransportPool();
	const runtime = wirePluginSecurityRuntime({ ...baseDeps, pool, agentDir: join(root, "agent") });
	const r3Registry = new PluginRegistryStore(join(root, "agent"));
	r3Registry.writeLocked({
		plugins: [makeTestInstalledPlugin({ pluginKey: "builtin:genomics", scope: "global" })],
		componentOwners: {},
	});
	const unregister = registerHostPluginSecurityContext(hostAgentDir, {
		accountStore: baseDeps.accountStore,
		grantService: baseDeps.grantService,
		injector: runtime.injector,
		redactor: runtime.redactor,
		registry: r3Registry,
	});
	const accountHandlers = createPluginAccountHandlers(makeCtx(join(root, "agent"), cwd), {
		...baseDeps,
		securityRuntime: runtime,
	});
	try {
		await accountHandlers["accounts.connect"]?.({
			provider: "alphagenome",
			method: "api_key",
			secret: "ag-r3-secret-556677",
			consumerId: "builtin:genomics",
		});
		const calls: Array<{ command: string; env?: NodeJS.ProcessEnv }> = [];
		const tools = buildSessionCustomTools({} as never, {
			cwd,
			bashOptions: {
				commandPrefix: "chcp.com 65001 >nul 2>&1",
				shellPath: "/custom/bin/bash",
				operations: {
					exec: async (command, _cwd, opts) => {
						calls.push({ command, env: opts.env });
						opts.onData(Buffer.from("ok\n"));
						return { exitCode: 0 };
					},
				},
			},
		});
		const mockExecCtx = {
			cwd,
			sessionManager: { getSessionId: () => "sess-r3", getSessionFile: () => undefined },
		} as never;
		const bashTool = tools.find((t) => t.name === "bash");
		expect(bashTool).toBeDefined();
		await bashTool?.execute("call-r3-1", { command: "echo hi" } as never, undefined, undefined, mockExecCtx);
		expect(calls).toHaveLength(1);
		expect(calls[0]?.command).toMatch(/^chcp\.com 65001 >nul 2>&1/u);
		expect(calls[0]?.command).toContain("echo hi");
		expect(calls[0]?.env?.ALPHAGENOME_API_KEY).toBe("ag-r3-secret-556677");

		// Verify shellPath is passed through without operations override (non-existent custom shell surfaces error)
		const shellPathTools = buildSessionCustomTools({} as never, {
			cwd,
			bashOptions: { shellPath: "/nonexistent/custom/bin/bash-r3-test" },
		});
		const shellPathBash = shellPathTools.find((t) => t.name === "bash");
		await expect(
			shellPathBash?.execute("call-r3-2", { command: "echo hi" } as never, undefined, undefined, mockExecCtx),
		).rejects.toThrow(/nonexistent\/custom\/bin\/bash-r3-test|ENOENT/iu);
	} finally {
		unregister();
		runtime.dispose();
	}
});
