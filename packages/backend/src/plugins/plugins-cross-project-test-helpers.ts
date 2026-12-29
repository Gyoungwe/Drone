import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AccountsConnectResult } from "@gyoungwe/drone-contracts/nsh-protocol";
import {
	createDefaultPluginAccountsDeps,
	createPluginAccountHandlers,
} from "../nsh-host/handlers/plugins-accounts";
import type { NshHostContext } from "../nsh-host/types";
import { buildBuiltinPackManifest } from "./command-index";
import { type InstalledPluginRecord, PluginRegistryStore } from "./registry";
import { getSciencePack } from "./science-packs";
import { SecretInjector } from "./secret-injector";
import { registerHostPluginSecurityContext } from "./session-skill-env";
import { SecretRedactor } from "./stream-redactor";

export function makeTestInstalledPlugin(
	overrides: Partial<InstalledPluginRecord> & { readonly pluginKey: string },
): InstalledPluginRecord {
	const pack = getSciencePack(overrides.pluginKey) ?? getSciencePack("builtin:literature");
	if (!pack) throw new Error("missing builtin:literature pack");
	const manifest = { ...buildBuiltinPackManifest(pack), pluginKey: overrides.pluginKey };
	return {
		installId: `inst-${overrides.pluginKey.replaceAll(":", "-")}`,
		sourceKey: `local:/tmp/${overrides.pluginKey}`,
		sourceKind: manifest.sourceKind,
		revision: "1",
		activeRevision: "1",
		scope: "global",
		enabled: true,
		disabledProjects: [],
		disabledSkillIds: [],
		installedAt: new Date(0).toISOString(),
		updatedAt: new Date(0).toISOString(),
		manifest,
		...overrides,
	};
}

export async function setupCrossProjectEnv(options?: { readonly installLiterature?: boolean }) {
	const root = await mkdtemp(join(tmpdir(), "drone-cross-project-secret-"));
	const agentDir = join(root, "agent");
	const projectA = join(root, "proj-a");
	const projectAB = join(root, "proj-ab");
	const projectB = join(root, "proj-b");
	await Promise.all([agentDir, projectA, projectAB, projectB].map((d) => mkdir(d, { recursive: true })));
	const deps = createDefaultPluginAccountsDeps(agentDir);
	const redactor = new SecretRedactor();
	const injector = new SecretInjector(deps.accountStore, deps.grantService, redactor);
	const registry = new PluginRegistryStore(agentDir);
	if (options?.installLiterature !== false) {
		registry.writeLocked({
			plugins: [makeTestInstalledPlugin({ pluginKey: "builtin:literature", scope: "global" })],
			componentOwners: {},
		});
	}
	const unregister = registerHostPluginSecurityContext(agentDir, {
		accountStore: deps.accountStore,
		grantService: deps.grantService,
		injector,
		redactor,
		registry,
	});
	const ctx: NshHostContext = {
		backend: {
			sessions: { reloadMcpSessions: async () => undefined } as unknown as NonNullable<
				NshHostContext["backend"]["sessions"]
			>,
		},
		agentDir,
		defaultCwd: projectA,
		workspaceRoots: new Set([projectA, projectAB, projectB]),
		extensionRoots: [],
		emitEvent: () => undefined,
	};
	return {
		root,
		agentDir,
		projectA,
		projectAB,
		projectB,
		deps,
		redactor,
		registry,
		ctx,
		handlers: createPluginAccountHandlers(ctx, deps),
		cleanup: async () => {
			unregister();
			await rm(root, { recursive: true, force: true });
		},
	};
}

export function connectPluginApiKey(
	handlers: ReturnType<typeof createPluginAccountHandlers>,
	provider: string,
	secret: string,
	extra?: Record<string, unknown>,
) {
	return handlers["accounts.connect"]?.({
		provider,
		label: provider,
		method: "api_key",
		secret,
		consumerKind: "plugin",
		consumerId: "builtin:literature",
		...extra,
	}) as Promise<AccountsConnectResult>;
}
