import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { createDefaultPluginAccountsDeps } from "../nsh-host/handlers/plugins-accounts";
import { buildBuiltinPackManifest } from "../plugins/command-index";
import { computePreviewDigest, PluginInstallTransactionManager } from "../plugins/install-transaction";
import { parsePluginManifestFromTree } from "../plugins/manifest";
import { assertTrustedProviderPolicy, getTrustedProvider } from "../plugins/provider-registry";
import { PluginRegistryStore } from "../plugins/registry";
import { getSciencePack } from "../plugins/science-packs";
import { SecretInjector } from "../plugins/secret-injector";
import {
	attachSessionLsCompatShim,
	disposeAllSessionLsCompatShims,
	disposeSessionLsCompatShim,
	registerHostPluginSecurityContext,
} from "../plugins/session-skill-env";
import { validateSourceTreeEntries } from "../plugins/source-tree";
import { SecretRedactor } from "../plugins/stream-redactor";
import { createPluginSkillBashTool } from "./plugin-bash-runtime";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
	while (cleanups.length > 0) await cleanups.pop()?.();
});

async function setupLiteratureSandbox() {
	const root = await mkdtemp(join(tmpdir(), "drone-bash-ls-"));
	const agentDir = join(root, "agent");
	const cwd = join(root, "proj");
	await mkdir(agentDir, { recursive: true });
	await mkdir(cwd, { recursive: true });
	cleanups.push(async () => {
		await disposeAllSessionLsCompatShims(agentDir);
		await rm(root, { recursive: true, force: true });
	});

	const registry = new PluginRegistryStore(agentDir);
	const litPack = getSciencePack("literature");
	if (!litPack) throw new Error("missing literature pack");
	const manifest = buildBuiltinPackManifest(litPack);
	registry.writeLocked({
		plugins: [
			{
				installId: "builtin-lit-global",
				pluginKey: manifest.pluginKey,
				sourceKey: manifest.sourceKey,
				sourceKind: "builtin_pack",
				revision: "rev1",
				activeRevision: "rev1",
				scope: "global",
				enabled: true,
				disabledProjects: [],
				disabledSkillIds: [],
				installedAt: new Date(0).toISOString(),
				updatedAt: new Date(0).toISOString(),
				manifest,
			},
		],
		componentOwners: {},
	});

	const { accountStore, grantService } = createDefaultPluginAccountsDeps(agentDir);
	const redactor = new SecretRedactor();
	const injector = new SecretInjector(accountStore, grantService, redactor);
	cleanups.push(
		registerHostPluginSecurityContext(agentDir, {
			accountStore,
			grantService,
			injector,
			redactor,
			registry,
		}),
	);
	return { agentDir, cwd };
}

it("forwards sessionId into resolveSessionSkillEnvSync so attached ls-compat-shim env reaches bash turns", async () => {
	const { agentDir, cwd } = await setupLiteratureSandbox();
	const handle = await attachSessionLsCompatShim(agentDir, cwd, {
		sessionId: "sess-bash-1",
		completePrompt: async () => "ok",
	});
	expect(handle).not.toBeNull();

	const captured: Array<Record<string, string | undefined> | undefined> = [];
	const bashTool = createPluginSkillBashTool(agentDir, cwd, {
		getSessionId: () => "sess-bash-1",
		operations: {
			exec: async (_command, _cwd, opts) => {
				captured.push(opts.env);
				return { exitCode: 0 };
			},
		},
	});
	const execCtx = {
		sessionManager: { getSessionId: () => "sess-bash-1", getSessionFile: () => undefined },
	} as never;
	await bashTool?.execute("tc-1", { command: "echo hi" }, undefined, undefined, execCtx);
	expect(captured[0]?.ANTIGRAVITY_LS_ADDRESS).toBe(handle?.shim.address);
	expect(captured[0]?.ANTIGRAVITY_CSRF_TOKEN).toBe(handle?.shim.csrfToken);
	expect(captured[0]?.ANTIGRAVITY_CONVERSATION_ID).toBe("sess-bash-1");

	await disposeSessionLsCompatShim(agentDir, "sess-bash-1");
	await bashTool?.execute("tc-2", { command: "echo hi" }, undefined, undefined, execCtx);
	expect(captured[1]?.ANTIGRAVITY_LS_ADDRESS).toBeUndefined();
});

it("passes revisionDir and pluginDataDir during PluginInstallTransactionManager.install MCP sync", async () => {
	const root = await mkdtemp(join(tmpdir(), "drone-tx-mcp-"));
	cleanups.push(() => rm(root, { recursive: true, force: true }));
	const agentDir = join(root, "agent");
	await mkdir(agentDir, { recursive: true });

	const tRoot = ["$", "{PLUGIN_ROOT}"].join("");
	const tData = ["$", "{PLUGIN_DATA}"].join("");
	const files = validateSourceTreeEntries([
		{
			relativePath: "plugin.json",
			content: Buffer.from(JSON.stringify({ name: "colab", version: "1.0.0" })),
		},
		{ relativePath: "server/run.py", content: Buffer.from("print('ok')\n") },
		{
			relativePath: "mcp_config.json",
			content: Buffer.from(
				JSON.stringify({
					mcpServers: {
						colab_mcp: { command: "uv", args: ["--directory", `${tRoot}/server`, `--data=${tData}`] },
					},
				}),
			),
		},
	]);
	const manifest = parsePluginManifestFromTree({
		sourceKind: "local_dir",
		sourceKey: "local:/ag/colab",
		files,
	});
	const tx = new PluginInstallTransactionManager(agentDir);
	const expectedPreviewDigest = computePreviewDigest({ manifest, files, scope: "global" });
	const out = await tx.install({ manifest, files, scope: "global", expectedPreviewDigest });

	const mcpDoc = JSON.parse(await readFile(join(agentDir, "mcp.json"), "utf8")) as {
		mcpServers: Record<string, { args?: string[] }>;
	};
	expect(mcpDoc.mcpServers.colab_mcp?.args).toEqual([
		"--directory",
		expect.stringContaining(join(out.record.installId, "revisions", out.record.activeRevision, "server")),
		expect.stringContaining(join("drone", "plugins", "data", out.record.installId)),
	]);
});

it("registers trusted policies for polite-email and crossref matching science-providers", () => {
	expect(getTrustedProvider("polite-email")).toMatchObject({
		method: "email",
		allowedEnvKeys: ["USER_EMAIL"],
		allowedDomains: ["api.unpaywall.org", "api.crossref.org", "eutils.ncbi.nlm.nih.gov"],
	});
	expect(getTrustedProvider("crossref")).toMatchObject({
		method: "api_key",
		allowedEnvKeys: ["CROSSREF_API_KEY"],
		allowedDomains: ["api.crossref.org"],
	});
	expect(() =>
		assertTrustedProviderPolicy({
			provider: "crossref",
			domains: ["evil.example"],
			delivery: "env",
			envKeys: ["CROSSREF_API_KEY"],
		}),
	).toThrow(/does not allow domain/u);
});
