import { mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { AccountsConnectResult } from "@gyoungwe/drone-contracts/nsh-protocol";
import { expect, it } from "vitest";
import { HostCredentialVault } from "../extensions/credential-vault";
import { makeHarnessExtension } from "../extensions/harness";
import { type EventBus, HostEventHub } from "../extensions/host-events";
import {
	areSameProjectPaths,
	areSameProjectPathsSync,
	normalizeProjectPathSync,
} from "../project/project-path";
import { childSessionHasBash, createPluginSkillBashTool } from "../session-engine/plugin-bash-runtime";
import { localFileKeyProtector } from "../storage/host-signing-key";
import { computeDomainsHash } from "./grant-service";
import { collectActiveManagedEnvKeys } from "./managed-env-hint";
import {
	connectPluginApiKey,
	makeTestInstalledPlugin,
	setupCrossProjectEnv,
} from "./plugins-cross-project-test-helpers";
import { isHijackEnvKey } from "./secret-injector";
import { isPluginEnabledInProject, resolveSessionSkillEnvSync } from "./session-skill-env";

it("1. preserves project installId when global+project share pluginKey, blocks legacy paused bypass & blocks uninstalled connect", async ({
	onTestFinished,
}) => {
	const env = await setupCrossProjectEnv({ installLiterature: false });
	onTestFinished(env.cleanup);
	const globalRec = makeTestInstalledPlugin({
		installId: "inst-global-1",
		pluginKey: "ext:dual",
		scope: "global",
	});
	const projRec = makeTestInstalledPlugin({
		installId: "inst-proj-1",
		pluginKey: "ext:dual",
		scope: "project",
		projectCwd: env.projectA,
	});
	env.registry.writeLocked({ plugins: [globalRec, projRec], componentOwners: {} });

	// Project installId must NOT collapse into global install
	expect(isPluginEnabledInProject(env.registry, "inst-proj-1", env.projectA)).toBe(true);
	expect(isPluginEnabledInProject(env.registry, "inst-proj-1", env.projectB)).toBe(false);
	await expect(
		connectPluginApiKey(env.handlers, "openalex", "oa_dual_esc_111111", {
			consumerId: "inst-proj-1",
			scope: "global",
		}),
	).rejects.toMatchObject({ code: "INVALID_ARGS" });

	// Uninstalled plugin cannot create grant via accounts.connect
	await expect(
		connectPluginApiKey(env.handlers, "openalex", "oa_uninstalled_222222", {
			consumerId: "ext:never-installed",
			scope: "global",
		}),
	).rejects.toMatchObject({ code: "NOT_FOUND" });

	// Paused legacy installId cannot be bypassed by switching canonical pluginKey
	const saved = (await env.handlers["accounts.connect"]?.({
		provider: "openalex",
		label: "OA2",
		method: "api_key",
		secret: "oa_saved_333333",
	})) as AccountsConnectResult;
	const legacyGrant = await env.deps.grantService.createGrant({
		accountId: saved.account.accountId,
		provider: "openalex",
		consumerKind: "plugin",
		consumerId: "inst-global-1",
		scope: "global",
		domains: ["api.openalex.org"],
		delivery: "env",
		envKeys: ["OPENALEX_API_KEY"],
	});
	await env.deps.grantService.checkDeclarationAndFreeze(legacyGrant.grantId, {
		domains: ["api.openalex.org", "content.openalex.org"],
		envKeys: ["OPENALEX_API_KEY"],
		delivery: "env",
		issuer: "https://api.openalex.org",
		audience: "https://api.openalex.org",
		scope: "global",
	});
	await expect(
		env.handlers["accounts.switch"]?.({
			provider: "openalex",
			accountId: saved.account.accountId,
			consumerKind: "plugin",
			consumerId: "ext:dual",
			scope: "global",
		}),
	).rejects.toMatchObject({ code: "GRANT_PAUSED" });
});

it("2. resignGrant refuses revoked and expired grants with GRANT_INACTIVE", async ({ onTestFinished }) => {
	const env = await setupCrossProjectEnv();
	onTestFinished(env.cleanup);
	const g1 = await env.deps.grantService.createGrant({
		accountId: "acct_1",
		provider: "openalex",
		consumerKind: "plugin",
		consumerId: "builtin:literature",
		scope: "global",
		domains: ["api.openalex.org"],
		delivery: "env",
		envKeys: ["OPENALEX_API_KEY"],
	});
	const hash = computeDomainsHash({
		domains: ["api.openalex.org"],
		envKeys: ["OPENALEX_API_KEY"],
		delivery: "env",
		issuer: "https://api.openalex.org",
		audience: "https://api.openalex.org",
		scope: "global",
	});
	await env.deps.grantService.revokeGrants({ grantId: g1.grantId });
	await expect(env.deps.grantService.resignGrant(g1.grantId, hash)).rejects.toMatchObject({
		code: "GRANT_INACTIVE",
	});

	const g2 = await env.deps.grantService.createGrant({
		accountId: "acct_2",
		provider: "ncbi",
		consumerKind: "plugin",
		consumerId: "builtin:literature",
		scope: "global",
		domains: ["eutils.ncbi.nlm.nih.gov"],
		delivery: "env",
		envKeys: ["NCBI_API_KEY"],
	});
	await env.deps.grantService.revokeGrants({ grantId: g2.grantId, markExpired: true });
	await expect(env.deps.grantService.resignGrant(g2.grantId, g2.domainsHash)).rejects.toMatchObject({
		code: "GRANT_INACTIVE",
	});
});

it("3. project-path resolves symlinked parent .. per OS realpath semantics (POSIX symlink-first, Win32 lexical)", async ({
	onTestFinished,
}) => {
	const env = await setupCrossProjectEnv();
	onTestFinished(env.cleanup);
	const realParent = join(env.root, "real-parent");
	const realChild = join(realParent, "child");
	const linkDir = join(env.root, "link-child");
	await mkdir(realChild, { recursive: true });
	await symlink(realChild, linkDir, process.platform === "win32" ? "junction" : undefined);

	// Direct symlink/junction always resolves to realChild across all platforms
	expect(areSameProjectPathsSync(linkDir, realChild)).toBe(true);
	expect(await areSameProjectPaths(linkDir, realChild)).toBe(true);

	const dotDot = `${linkDir}/..`;
	// POSIX kernel resolves symlinks before `..` (so `/tmp/..` -> `/private`, not `/`);
	// Win32 GetFullPathNameW collapses `..` lexically before symlinks/junctions.
	const expectedParent = process.platform === "win32" ? env.root : realParent;
	const otherParent = process.platform === "win32" ? realParent : env.root;
	expect(areSameProjectPathsSync(dotDot, otherParent)).toBe(false);
	expect(areSameProjectPathsSync(dotDot, expectedParent)).toBe(true);
	expect(await areSameProjectPaths(dotDot, otherParent)).toBe(false);
	expect(await areSameProjectPaths(dotDot, expectedParent)).toBe(true);
	expect(normalizeProjectPathSync(`${dotDot}/nonexistent-sub`)).toBe(
		normalizeProjectPathSync(join(expectedParent, "nonexistent-sub")),
	);
});

async function askResearchCred(agentDir: string, cwd: string, service: string): Promise<unknown> {
	const listeners = new Map<string, Set<(d: unknown) => void>>();
	const bus: EventBus = {
		emit: (ch, d) => {
			for (const fn of listeners.get(ch) ?? []) fn(d);
		},
		on: (ch, fn) => {
			const set = listeners.get(ch) ?? new Set();
			set.add(fn);
			listeners.set(ch, set);
			return () => set.delete(fn);
		},
	};
	const lifecycle = new Map<string, (ev: unknown, ctx: unknown) => void>();
	const vault = new HostCredentialVault(
		join(agentDir, "drone", "host-credentials.enc"),
		() => localFileKeyProtector,
	);
	(
		makeHarnessExtension({ credentials: vault, hostEvents: new HostEventHub(), agentDir }, "main") as {
			factory: (api: never) => void;
		}
	).factory({
		events: bus,
		registerTool: () => undefined,
		on: (ev: string, fn: (e: unknown, c: unknown) => void) => lifecycle.set(ev, fn),
	} as never);
	lifecycle.get("session_start")?.(
		{},
		{ cwd, sessionManager: { getSessionId: () => "s1", getBranch: () => [] } },
	);
	let answer: unknown = "unset";
	bus.emit("pi-research:credential", {
		v: 1,
		service,
		reply: (v: unknown) => {
			answer = v;
		},
	});
	return await answer;
}

it("4. pi-research:credential ignores non-plugin (mcp_server) grants", async ({ onTestFinished }) => {
	const env = await setupCrossProjectEnv();
	onTestFinished(env.cleanup);
	const saved = (await env.handlers["accounts.connect"]?.({
		provider: "openalex",
		label: "MCP Only",
		method: "api_key",
		secret: "oa_mcp_only_secret_999999",
	})) as AccountsConnectResult;
	await env.deps.grantService.createGrant({
		accountId: saved.account.accountId,
		provider: "openalex",
		consumerKind: "mcp_server",
		consumerId: "some-mcp-server",
		scope: "global",
		domains: ["api.openalex.org"],
		delivery: "env",
		envKeys: ["OPENALEX_API_KEY"],
	});
	expect(await askResearchCred(env.agentDir, env.projectA, "openalex")).toBeNull();
});

async function execBashWithEnv(
	agentDir: string,
	cwd: string,
	overrides: Readonly<Record<string, string>>,
): Promise<NodeJS.ProcessEnv | undefined> {
	let capturedEnv: NodeJS.ProcessEnv | undefined;
	const bashTool = createPluginSkillBashTool(agentDir, cwd, {
		operations: {
			exec: async (_cmd, _cwd, opts) => {
				capturedEnv = opts.env;
				return { exitCode: 0 };
			},
		},
	});
	const prev = Object.keys(overrides).map((k) => [k, process.env[k]] as const);
	for (const [k, v] of Object.entries(overrides)) process.env[k] = v;
	try {
		await (bashTool as unknown as { execute: (...args: unknown[]) => Promise<unknown> }).execute(
			"tc-1",
			{ command: "true" },
			undefined,
			undefined,
			{ sessionManager: { getSessionId: () => "s-bash", getSessionFile: () => undefined } },
		);
		return capturedEnv;
	} finally {
		for (const [k, v] of prev) {
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
		}
	}
}

it("5. bash spawnHook strips hijack & stale secret env even when 0 secrets resolve, and R_PROFILE*/R_ENVIRON* match as prefixes", async ({
	onTestFinished,
}) => {
	expect(isHijackEnvKey("R_PROFILE_SITE")).toBe(true);
	expect(isHijackEnvKey("R_ENVIRON_CUSTOM")).toBe(true);
	const env = await setupCrossProjectEnv();
	onTestFinished(env.cleanup);
	await connectPluginApiKey(env.handlers, "openalex", "oa_proj_a_only_555555", {
		scope: "project",
		projectCwd: env.projectA,
	});
	const capturedEnv = await execBashWithEnv(env.agentDir, env.projectB, {
		NODE_OPTIONS: "--require /tmp/hijack.js",
		R_PROFILE_SITE: "/tmp/evil.R",
		OPENALEX_API_KEY: "stale_inherited_key_should_be_stripped",
	});
	expect(capturedEnv?.NODE_OPTIONS).toBeUndefined();
	expect(capturedEnv?.R_PROFILE_SITE).toBeUndefined();
	expect(capturedEnv?.OPENALEX_API_KEY).toBeUndefined();
});

it("6. managed-env-hint tolerates malformed grant entries and childSessionHasBash matches SDK tool modifiers", async ({
	onTestFinished,
}) => {
	const env = await setupCrossProjectEnv();
	onTestFinished(env.cleanup);
	const fakeGrantService = {
		listGrants: () => ({
			revision: 1,
			grants: [
				null,
				{ consumerKind: "plugin", status: "active", delivery: "env", consumerId: 123, provider: null },
				{
					consumerKind: "plugin",
					status: "active",
					delivery: "env",
					consumerId: "builtin:literature",
					provider: "openalex",
				},
			],
		}),
		findActiveGrant: () => ({ envKeys: [null, 42, "OPENALEX_API_KEY"] }),
	};
	expect(
		collectActiveManagedEnvKeys(env.agentDir, env.projectA, {
			grantService: fakeGrantService as never,
			registry: env.registry,
		}),
	).toEqual(["OPENALEX_API_KEY"]);

	expect(childSessionHasBash(["read", "bash"])).toBe(true);
	expect(childSessionHasBash(["read", "bash:readonly"])).toBe(true);
	expect(childSessionHasBash(["read", "grep"])).toBe(false);
	expect(childSessionHasBash(["+tool_search"])).toBe(true);
	expect(childSessionHasBash(["+tool_search"], ["read"])).toBe(false);
	expect(childSessionHasBash(["-bash"])).toBe(false);
	expect(childSessionHasBash(["-bash", "+bash"])).toBe(true);
	expect(childSessionHasBash(["+bash", "-bash"])).toBe(false);
});

it("7. D1+D2: uninstalled plugin fails closed across bash/credential/hint, and corrupt grants.json strips static provider envKeys", async ({
	onTestFinished,
}) => {
	const env = await setupCrossProjectEnv();
	onTestFinished(env.cleanup);
	await connectPluginApiKey(env.handlers, "openalex", "oa_uninstall_secret_123456", { scope: "global" });
	// Uninstall plugin while leaving its grant intact in grants.json
	env.registry.writeLocked({ plugins: [], componentOwners: {} });
	expect(resolveSessionSkillEnvSync(env.agentDir, env.projectA).injectedCount).toBe(0);
	expect(collectActiveManagedEnvKeys(env.agentDir, env.projectA)).toEqual([]);
	expect(await askResearchCred(env.agentDir, env.projectA, "openalex")).toBeNull();

	// D2: Corrupt grants.json must still strip inherited static provider envKeys + hijack vars
	await writeFile(env.deps.grantService.filePath, "{corrupt-json", "utf8");
	const capturedEnv = await execBashWithEnv(env.agentDir, env.projectA, {
		OPENALEX_API_KEY: "inherited_stale_key_on_corrupt_grants",
		LD_PRELOAD: "/tmp/evil.so",
		R_ENVIRON_USER: "/tmp/evil.Renviron",
	});
	expect(capturedEnv?.OPENALEX_API_KEY).toBeUndefined();
	expect(capturedEnv?.LD_PRELOAD).toBeUndefined();
	expect(capturedEnv?.R_ENVIRON_USER).toBeUndefined();
});
