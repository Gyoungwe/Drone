import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
	AccountsConnectResult,
	AccountsDisconnectProviderResult,
	AccountsListResult,
	AccountsMigrationPlanResult,
	AccountsResignResult,
	AccountsRevokeResult,
	AccountsRunMigrationResult,
	AccountsSwitchResult,
	PluginDetailDto,
} from "@gyoungwe/drone-contracts/nsh-protocol";
import { expect, it, vi } from "vitest";
import { computeDomainsHash } from "../../plugins/grant-service";
import { makeTestInstalledPlugin } from "../../plugins/plugins-cross-project-test-helpers";
import { PluginRegistryStore } from "../../plugins/registry";
import type { NshHostContext } from "../types";
import { installCatalogConnector } from "./connectors-catalog-install";
import { createPluginHandlers } from "./plugins";
import {
	createDefaultPluginAccountsDeps,
	createPluginAccountHandlers,
	createPluginAccountResolver,
} from "./plugins-accounts";
import { createPluginPermissionHandlers, createPluginPermissionResolver } from "./plugins-permissions";

async function createCtx() {
	const root = await mkdtemp(join(tmpdir(), "drone-handlers-accounts-"));
	const agentDir = join(root, "agent");
	const cwd = join(root, "project-a");
	await mkdir(agentDir, { recursive: true });
	await mkdir(cwd, { recursive: true });
	new PluginRegistryStore(agentDir).writeLocked({
		plugins: [makeTestInstalledPlugin({ pluginKey: "builtin:literature", scope: "global" })],
		componentOwners: {},
	});
	const events: unknown[] = [];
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
		emitEvent: (ev) => events.push(ev),
	};
	return { root, agentDir, cwd, ctx, events };
}

it("handles connect, list, switch, and disconnectProvider without leaking secrets", async ({
	onTestFinished,
}) => {
	const { root, agentDir, cwd, ctx } = await createCtx();
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	const deps = createDefaultPluginAccountsDeps(agentDir);
	const acct = createPluginAccountHandlers(ctx, deps);
	const s1 = "ncbi_secret_alpha_111111";
	const s2 = "ncbi_secret_beta_222222";
	const c1 = (await acct["accounts.connect"]?.({
		provider: "ncbi",
		label: "Primary",
		method: "api_key",
		secret: s1,
		consumerKind: "plugin",
		consumerId: "builtin:literature",
		scope: "project",
		projectCwd: cwd,
		domains: ["eutils.ncbi.nlm.nih.gov"],
		envKeys: ["NCBI_API_KEY"],
		delivery: "env",
	})) as AccountsConnectResult;
	const c2 = (await acct["accounts.connect"]?.({
		provider: "ncbi",
		label: "Secondary",
		method: "api_key",
		secret: s2,
	})) as AccountsConnectResult;
	expect(JSON.stringify(c1)).not.toContain(s1);
	const listed = (await acct["accounts.list"]?.({ provider: "ncbi", cwd })) as AccountsListResult;
	expect(listed.accounts).toHaveLength(2);
	expect(JSON.stringify(listed)).not.toContain(s2);
	const sw = (await acct["accounts.switch"]?.({
		provider: "ncbi",
		accountId: c2.account.accountId,
		consumerKind: "plugin",
		consumerId: "builtin:literature",
		scope: "project",
		projectCwd: cwd,
	})) as AccountsSwitchResult;
	expect(sw.grant.accountId).toBe(c2.account.accountId);
	const otherProvider = (await acct["accounts.connect"]?.({
		provider: "openalex",
		label: "OpenAlex",
		method: "api_key",
		secret: "openalex_secret_999999",
	})) as AccountsConnectResult;
	await expect(
		acct["accounts.switch"]?.({
			provider: "ncbi",
			accountId: otherProvider.account.accountId,
			consumerKind: "plugin",
			consumerId: "builtin:literature",
			scope: "project",
			projectCwd: cwd,
		}),
	).rejects.toMatchObject({ code: "INVALID_ARGS" });
	await expect(acct["accounts.revoke"]?.({})).rejects.toMatchObject({ code: "INVALID_ARGS" });
	const disc = (await acct["accounts.disconnectProvider"]?.({
		provider: "ncbi",
	})) as AccountsDisconnectProviderResult;
	expect(disc.removedAccountIds).toHaveLength(2);
});

it("handles drift resign, revoke, and PluginHandlerDeps account/permission resolvers", async ({
	onTestFinished,
}) => {
	const { root, agentDir, cwd, ctx } = await createCtx();
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	const deps = createDefaultPluginAccountsDeps(agentDir);
	const acct = createPluginAccountHandlers(ctx, deps);
	const perm = createPluginPermissionHandlers(ctx);
	const plugins = createPluginHandlers(ctx, {
		accountResolver: createPluginAccountResolver(agentDir, deps),
		permissionResolver: createPluginPermissionResolver(agentDir),
	});
	const conn = (await acct["accounts.connect"]?.({
		provider: "ncbi",
		label: "Primary",
		method: "api_key",
		secret: "ncbi_secret_drift_123456",
		consumerKind: "plugin",
		consumerId: "builtin:literature",
		scope: "project",
		projectCwd: cwd,
		domains: ["eutils.ncbi.nlm.nih.gov"],
		envKeys: ["NCBI_API_KEY"],
		delivery: "env",
	})) as AccountsConnectResult;
	const grantId = conn.grant?.grantId ?? "";
	const decl = {
		domains: ["eutils.ncbi.nlm.nih.gov", "api.ncbi.nlm.nih.gov"],
		envKeys: ["NCBI_API_KEY"],
		delivery: "env" as const,
		issuer: "https://api.ncbi.nlm.nih.gov",
		audience: "https://eutils.ncbi.nlm.nih.gov",
		scope: "project" as const,
	};
	await deps.grantService.checkDeclarationAndFreeze(grantId, decl);
	const detail = (await plugins["plugins.getDetail"]?.({
		pluginKey: "builtin:literature",
		cwd,
	})) as PluginDetailDto;
	expect(detail.availability.accountStatus).toBe("paused_drift");
	const res = (await acct["accounts.resign"]?.({
		grantId,
		expectedDomainsHash: computeDomainsHash(decl),
	})) as AccountsResignResult;
	expect(res.grant.status).toBe("active");
	const permRes = (await perm["plugins.listPermissions"]?.({ pluginKey: "builtin:literature" })) as
		| { rules?: unknown[] }
		| undefined;
	expect(Array.isArray(permRes?.rules)).toBe(true);
	const rev = (await acct["accounts.revoke"]?.({ grantId })) as AccountsRevokeResult;
	expect(rev.revokedGrantIds).toEqual([grantId]);
});

it("blocks plaintext secrets in connectors-catalog-install and migrates legacy mcp.json via RPC", async ({
	onTestFinished,
}) => {
	const { root, agentDir, ctx } = await createCtx();
	onTestFinished(() => rm(root, { recursive: true, force: true }));

	// Reject direct plaintext API key in connector install
	await expect(
		installCatalogConnector(ctx, {
			id: "zotero-mcp",
			name: "zotero-mcp",
			transport: "stdio",
			command: "uvx",
			args: ["zotero-mcp"],
			env: { ZOTERO_API_KEY: "plain_secret_should_be_rejected" },
		}),
	).rejects.toThrow(/HostCredentialVault/i);

	// Legacy mcp.json with plaintext secret can be migrated via accounts.migrationPlan + runMigration
	const mcpPath = join(agentDir, "mcp.json");
	await writeFile(
		mcpPath,
		JSON.stringify({
			mcpServers: {
				"zotero-mcp": {
					command: "uvx",
					args: ["zotero-mcp"],
					env: { ZOTERO_API_KEY: "legacy_zot_key_9999" },
				},
			},
		}),
		"utf8",
	);
	const acctHandlers = createPluginAccountHandlers(ctx);
	const plan = (await acctHandlers["accounts.migrationPlan"]?.()) as AccountsMigrationPlanResult;
	expect(plan.items).toHaveLength(1);

	const mig = (await acctHandlers["accounts.runMigration"]?.({
		planId: plan.planId,
	})) as AccountsRunMigrationResult;
	expect(mig.ok).toBe(true);
	const cleaned = await readFile(mcpPath, "utf8");
	expect(cleaned).not.toContain("legacy_zot_key_9999");
});

it("returns full cross-project non-secret grant summaries when cwd is omitted or includeOtherProjects is true", async ({
	onTestFinished,
}) => {
	const { root, agentDir, cwd: projectA, ctx } = await createCtx();
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	const projectB = join(root, "project-b");
	await mkdir(projectB, { recursive: true });
	const deps = createDefaultPluginAccountsDeps(agentDir);
	const acct = createPluginAccountHandlers(ctx, deps);

	const oaSecret = "oa_proj_a_only_secret_111111";
	const ncbiSecret = "ncbi_proj_b_only_secret_222222";
	await acct["accounts.connect"]?.({
		provider: "openalex",
		label: "OpenAlex A",
		method: "api_key",
		secret: oaSecret,
		consumerKind: "plugin",
		consumerId: "builtin:literature",
		scope: "project",
		projectCwd: projectA,
	});
	await acct["accounts.connect"]?.({
		provider: "ncbi",
		label: "NCBI B",
		method: "api_key",
		secret: ncbiSecret,
		consumerKind: "plugin",
		consumerId: "builtin:literature",
		scope: "project",
		projectCwd: projectB,
	});

	// Scoped list for projectB excludes projectA grant
	const scopedB = (await acct["accounts.list"]?.({ cwd: projectB })) as AccountsListResult;
	expect(scopedB.grants.map((g) => g.provider)).toEqual(["ncbi"]);

	// Omitting cwd returns all grants with scope + projectCwd and zero secrets
	const allNoCwd = (await acct["accounts.list"]?.({})) as AccountsListResult;
	expect(allNoCwd.grants.map((g) => g.provider).sort()).toEqual(["ncbi", "openalex"]);
	expect(allNoCwd.grants.find((g) => g.provider === "openalex")).toMatchObject({
		scope: "project",
		projectCwd: projectA,
	});
	expect(JSON.stringify(allNoCwd)).not.toContain(oaSecret);
	expect(JSON.stringify(allNoCwd)).not.toContain(ncbiSecret);

	// Passing cwd + includeOtherProjects: true also returns full cross-project non-secret grant summaries
	const allFlag = (await acct["accounts.list"]?.({
		cwd: projectB,
		includeOtherProjects: true,
	})) as AccountsListResult;
	expect(allFlag.grants.map((g) => g.provider).sort()).toEqual(["ncbi", "openalex"]);
	expect(allFlag.grants.find((g) => g.provider === "openalex")?.projectCwd).toBe(projectA);
	expect(JSON.stringify(allFlag)).not.toContain(oaSecret);
	expect(JSON.stringify(allFlag)).not.toContain(ncbiSecret);

	// Non-string cwd/provider/consumerId inputs are ignored safely without TypeError or secret leakage
	const malformed = (await acct["accounts.list"]?.({
		cwd: 123 as unknown as string,
		provider: { bad: true } as unknown as string,
		consumerId: ["x"] as unknown as string,
	})) as AccountsListResult;
	expect(malformed.grants).toHaveLength(2);
	expect(JSON.stringify(malformed)).not.toContain(oaSecret);
});
