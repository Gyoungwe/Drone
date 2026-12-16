import { isAbsolute } from "node:path";
import { readBundledExtensions } from "../../extensions/bundled";
import { resolveAntigravityAccountEmail } from "../../session-engine/antigravity-account";
import { hasDroneAgyLogin } from "../../session-engine/antigravity-cli-login";
import { mcpSettings } from "../../session-engine/mcp-settings";
import { SettingsManager } from "../../session-engine/sdk";
import { getSubscriptionQuota } from "../../settings/subscription-quota";
import { disabledExtensions } from "../extension-state";
import { preferences } from "../state";
import {
	type AccountQuotaProviderItem,
	type AccountQuotaSnapshot,
	type BuiltinExtensionInfo,
	type DroneSettingsSnapshot,
	type LocalExtensionEntry,
	type NshHostContext,
	NshHostError,
	type RpcHandler,
	type SkillCatalogEntry,
	type StatusBarItem,
} from "../types";
import {
	addMcpServerStructured,
	detectAcpIntegrations,
	formatMcpEntry,
	type McpServerInput,
	toggleAcpIntegration,
	updateMcpServerStructured,
} from "./acp-detect";
import { connectorCatalogHandlers } from "./connectors-catalog";
import { pickExtensionFolderPath, updateBuiltinExtensionEntry } from "./extensions-update";
import { mobileLinkHandlers } from "./mobile-link-handler";
import { modelHandlers } from "./models";
import { nativePrompt } from "./native-auth";
import { authorizeConnectorWithLoopback } from "./oauth-loopback";
import { sanitizeSecretText } from "./settings-guards";
import { createMcpActionHandlers } from "./settings-mcp-actions";
import { hydrateSkillsWithUsage, readUsageStats, usageSettings, usageStatsPath } from "./settings-usage";
import { hydrateMcp } from "./settings-usage-cleanup";
import { skillSettings } from "./skills";
import { taskAssistance } from "./task-assistance";
import { isWebdavPasswordSet, normalizeWebdavEndpoint, webdavHandlers } from "./webdav-handler";
import { workspacePath } from "./workspace";

function sanitizeProbeError(raw?: string): string {
	return sanitizeSecretText(raw, "Provider probe failed");
}

function createModelSettings(ctx: NshHostContext): Record<string, RpcHandler> {
	const modelApi = modelHandlers(ctx);
	return {
		...modelApi,
		"settings.syncUpstreamModels": async (rawProvider) => {
			const provider = String(rawProvider ?? "");
			if (!ctx.backend.settings) throw new NshHostError("SERVICE_UNAVAILABLE", "Settings unavailable");
			const result = await ctx.backend.settings.syncProviderModels({ providerId: provider });
			const models = await modelApi["settings.listModels"]();
			return { added: result.synced, total: result.total, models };
		},
		"settings.testProvider": async (rawProvider) => {
			const provider = String(rawProvider ?? "");
			const start = Date.now();
			if (!ctx.backend.settings) {
				return { ok: false, latencyMs: 0, message: "Settings service unavailable" };
			}
			const res = await ctx.backend.settings.testProvider(provider);
			return {
				ok: res.ok,
				latencyMs: Date.now() - start,
				message: res.ok ? "OK" : sanitizeProbeError(res.error),
			};
		},
	};
}

function extensionCatalog(ctx: NshHostContext) {
	const disabled = disabledExtensions(ctx);
	const builtinList: BuiltinExtensionInfo[] = readBundledExtensions(ctx.extensionRoots ?? []).map((ext) => ({
		id: ext.key,
		source: "builtin",
		name: ext.name,
		version: ext.version,
		description: `Bundled Pi extension ${ext.name}`,
		enabled: true,
	}));

	const listBuiltin = async (): Promise<BuiltinExtensionInfo[]> => {
		const off = await disabled.read();
		return builtinList.map((e) => ({ ...e, enabled: !off.includes(e.id) }));
	};
	const packages = ctx.backend.packages;
	const listLocal = async (): Promise<LocalExtensionEntry[]> => {
		const off = await disabled.read();
		const sources = (await packages?.listPluginSources?.()) ?? [];
		return sources
			.filter((r) => r.kind === "local")
			.map((r) => ({
				id: r.installPath,
				path: r.source,
				source: r.source,
				label: r.packageName,
				enabled: !off.includes(r.installPath),
				loadedAt: Date.parse(r.installedAt),
			}));
	};
	return { disabled, listBuiltin, listLocal, packages };
}

function createExtensionSettings(ctx: NshHostContext): Record<string, RpcHandler> {
	const { disabled, listBuiltin, listLocal, packages } = extensionCatalog(ctx);
	const addLocal = async (path: unknown) => {
		if (typeof path !== "string" || !isAbsolute(path))
			throw new NshHostError("INVALID_PATH", "Absolute local path required");
		const source = await workspacePath(ctx, path, true);
		if (!packages?.previewPluginSource || !packages.installPluginSource)
			throw new NshHostError("SERVICE_UNAVAILABLE", "Package service unavailable");
		const request = { kind: "local", path: source } as const;
		const preview = await packages.previewPluginSource(request);
		const result = await packages.installPluginSource(request, preview.integrity);
		if (!result.record) throw new NshHostError("INSTALL_FAILED", "Local extension installation failed");
		await ctx.backend.sessions?.reloadMcpSessions?.();
		const installed = (await listLocal()).find((item) => item.id === result.record?.installPath);
		if (!installed) throw new Error("Extension verification failed");
		return installed;
	};
	const removeLocal = async (id: unknown) => {
		const found = (await listLocal()).find((item) => item.id === id);
		if (!found || !packages) throw new NshHostError("NOT_FOUND", "Unknown local extension");
		const receipt = await packages.removePackage(found.id, "user");
		if (receipt.status !== "succeeded" || (await listLocal()).some((item) => item.id === id))
			throw new Error("Extension removal failed");
		await disabled.update((ids) => ids.filter((i) => i !== found.id));
		await ctx.backend.sessions?.reloadMcpSessions?.();
	};
	return {
		"settings.setExtensionEnabled": async (id, enabled) => {
			const entry = [...(await listBuiltin()), ...(await listLocal())].find((e) => e.id === id);
			if (!entry || typeof enabled !== "boolean" || entry.id === "drone-harness")
				throw new NshHostError("INVALID_ARGS", "Unknown or protected extension");
			await disabled.update((ids) =>
				enabled ? ids.filter((i) => i !== id) : [...new Set([...ids, entry.id])],
			);
			await ctx.backend.sessions?.reloadMcpSessions?.();
		},
		"settings.listExtensions": async () => ({ builtin: await listBuiltin(), local: await listLocal() }),
		"settings.addLocalExtension": addLocal,
		"settings.removeLocalExtension": removeLocal,
		"settings.pickExtensionFolder": () => pickExtensionFolderPath(ctx),
		"settings.updateBuiltinExtension": async (rawName): Promise<BuiltinExtensionInfo> => {
			const name = String(rawName ?? "");
			const found = (await listBuiltin()).find((e) => e.name === name || e.id === name);
			if (!found) throw new NshHostError("NOT_FOUND", `Builtin extension not found: ${name}`);
			return updateBuiltinExtensionEntry(ctx, packages, found);
		},
		"extensions.listBuiltin": listBuiltin,
		"extensions.listLocal": listLocal,
		"extensions.addLocal": addLocal,
		"extensions.removeLocal": removeLocal,
	};
}

function integrationSettings(ctx: NshHostContext): Record<string, RpcHandler> {
	const api = mcpSettings(ctx.agentDir);
	const reload = () => ctx.backend.sessions?.reloadMcpSessions?.();
	return {
		"settings.listIntegrations": async () => [
			...(await detectAcpIntegrations(ctx)),
			...hydrateMcp(api.list().map(formatMcpEntry), readUsageStats(usageStatsPath(ctx.agentDir))),
		],
		"settings.addMcpServer": async (rawInput) => {
			if (rawInput && typeof rawInput === "object" && !Array.isArray(rawInput)) {
				const created = await addMcpServerStructured(ctx.agentDir, rawInput as McpServerInput);
				await reload();
				return created;
			}
			const name = await nativePrompt({ message: "MCP · 服务器名称", visible: true });
			const url = await nativePrompt({ message: "MCP · HTTPS URL", visible: true });
			const created = await addMcpServerStructured(ctx.agentDir, { name, transport: "https", url });
			await reload();
			return created;
		},
		"settings.updateMcpServer": async (rawName, rawPatch) => {
			const updated = await updateMcpServerStructured(ctx.agentDir, rawName, rawPatch);
			await reload();
			return updated;
		},
		"settings.removeMcpServer": async (id) => {
			api.remove(id);
			await reload();
		},
		"settings.toggleIntegration": async (id, enabled) => {
			if (typeof enabled !== "boolean") throw new NshHostError("INVALID_ARGS", "Expected boolean");
			if (typeof id === "string" && id.startsWith("acp:")) {
				return toggleAcpIntegration(ctx, id, enabled);
			}
			const entry = api.toggle(id, enabled);
			await reload();
			return formatMcpEntry(entry);
		},
		"settings.listMcpTools": (id) =>
			api.tools(id).catch(() => {
				throw new NshHostError("MCP_UNAVAILABLE", "Tool inventory unavailable. Check /mcp");
			}),
		"settings.listConnectors": api.connectors,
		"settings.authorizeConnector": async (id) => {
			try {
				await authorizeConnectorWithLoopback({
					id,
					authorize: api.authorize,
					openBrowser: async (url) => {
						await nativePrompt({ url });
					},
					manualPrompt: (signal) => nativePrompt({ message: "OAuth · 回调地址" }, signal),
				});
				await reload();
			} catch {
				throw new NshHostError("AUTH_FAILED", "Connector authorization incomplete");
			}
		},
		...createMcpActionHandlers({
			list: api.list,
			tools: (name) => api.tools(name),
			reload,
		}),
		...connectorCatalogHandlers(ctx),
	};
}

function resolveQuotaAccountName(
	ctx: NshHostContext,
	provider: { providerId: string; label: string; accountEmail?: unknown; account?: unknown },
): string {
	if (provider.providerId === "antigravity") {
		const email = resolveAntigravityAccountEmail({
			agentDir: ctx.agentDir,
			homeDir: "",
			hasDroneLogin: hasDroneAgyLogin(ctx.agentDir),
			source: "agy-cli",
		});
		if (email) return email;
	}
	for (const candidate of [provider.accountEmail, provider.account]) {
		if (typeof candidate === "string" && candidate.trim()) return candidate.trim();
	}
	return provider.label;
}

function quotaSettings(ctx: NshHostContext): Record<string, RpcHandler> {
	const readQuota = async (): Promise<AccountQuotaSnapshot> => {
		const rawProviders = (await getSubscriptionQuota()).providers;
		const providers: AccountQuotaProviderItem[] = [];
		for (const p of rawProviders) {
			if (!p.groups.length) continue;
			const buckets = p.groups.flatMap((g) => g.buckets);
			const short = buckets.find((b) => b.window === "5h");
			const weekly = buckets.find((b) => b.window === "weekly");
			if (!short || !weekly) continue;
			providers.push({
				provider: p.providerId,
				accountName: resolveQuotaAccountName(ctx, p),
				fiveHourRemainingPct: short.remainingPercent,
				sevenDayRemainingPct: weekly.remainingPercent,
			});
		}
		const first = providers[0];
		if (!first) throw new NshHostError("QUOTA_UNAVAILABLE", "Subscription quota unavailable");
		return {
			accountName: first.accountName,
			fiveHourRemainingPct: first.fiveHourRemainingPct,
			sevenDayRemainingPct: first.sevenDayRemainingPct,
			...(first.provider ? { provider: first.provider } : {}),
			...(providers.length > 1 ? { providers } : {}),
		};
	};
	return {
		"settings.accountQuota": readQuota,
		"statusBar.quota": readQuota,
		"statusBar.listItems": async (): Promise<StatusBarItem[]> => [
			{ id: "host-mode", align: "left", label: "NSH Pure Node", tone: "ok" },
		],
	};
}

function syncRuntimePermissionMode(ctx: NshHostContext, mode: "default" | "full"): void {
	const perms = ctx.backend.sessionPermissions;
	const active = ctx.backend.sessions?.listActiveSessionRuntime?.() ?? [];
	if (!perms || !active.length) return;
	const mapped = mode === "full" ? "fullAccess" : "default";
	for (const rt of active) {
		try {
			perms.setMode(rt.sessionId, mapped);
		} catch {
			// Ignore sessions not yet bound to SessionPermissionService.
		}
	}
}

function readPiAutoCompact(ctx: NshHostContext, fallback: boolean): boolean {
	try {
		return SettingsManager.create(ctx.defaultCwd, ctx.agentDir).getCompactionEnabled();
	} catch {
		return fallback;
	}
}

function writePiAutoCompact(ctx: NshHostContext, enabled: boolean): void {
	SettingsManager.create(ctx.defaultCwd, ctx.agentDir).setCompactionEnabled(enabled);
}

function coreSettings(ctx: NshHostContext): Record<string, RpcHandler> {
	const state = preferences(ctx);
	const brain = taskAssistance(ctx);
	const snapshot = async ({ fallbackBotIds: _ids, ...visible }: Awaited<ReturnType<typeof state.read>>) => {
		const fb = await brain.read();
		const webdavPasswordSet = await isWebdavPasswordSet(ctx, visible.webdavUrl);
		return {
			...visible,
			autoCompact: readPiAutoCompact(ctx, visible.autoCompact),
			fastBrainEnabled: fb.mode !== null,
			...(fb.model ? { fastBrainModel: fb.model } : {}),
			...(fb.latencyMs !== undefined ? { fastBrainLatencyMs: fb.latencyMs } : {}),
			...(webdavPasswordSet ? { webdavPasswordSet: true } : {}),
		};
	};

	return {
		...brain.handlers,
		"settings.get": async (): Promise<DroneSettingsSnapshot> => {
			const translationModel = await ctx.backend.models?.getTranslationModel();
			return {
				...(await snapshot(await state.read())),
				...(translationModel ? { translationModel } : {}),
			};
		},
		"settings.patch": async (rawPatch): Promise<DroneSettingsSnapshot> => {
			const { fastBrainEnabled, ...patch } = (rawPatch ?? {}) as Partial<DroneSettingsSnapshot>;
			const allowed = new Set([
				"language",
				"defaultModel",
				"autoCompact",
				"permissionMode",
				"translationModel",
				"webdavUrl",
				"webdavEnabled",
			]);
			if (Object.keys(patch).some((key) => !allowed.has(key)))
				throw new NshHostError("INVALID_ARGS", "Unknown preference");
			if (patch.autoCompact !== undefined) {
				if (typeof patch.autoCompact !== "boolean")
					throw new NshHostError("INVALID_ARGS", "Expected boolean autoCompact");
				writePiAutoCompact(ctx, patch.autoCompact);
			}
			if (patch.permissionMode !== undefined) {
				if (patch.permissionMode !== "default" && patch.permissionMode !== "full")
					throw new NshHostError("INVALID_ARGS", "Invalid permission mode");
				syncRuntimePermissionMode(ctx, patch.permissionMode);
			}
			if (fastBrainEnabled !== undefined) {
				if (typeof fastBrainEnabled !== "boolean") throw new NshHostError("INVALID_ARGS", "Expected boolean");
				await brain.setMode(fastBrainEnabled ? "local" : null);
			}
			if (patch.translationModel !== undefined) {
				await ctx.backend.models?.setTranslationModel(patch.translationModel || null);
			}
			if (patch.webdavUrl !== undefined) {
				if (typeof patch.webdavUrl !== "string") {
					throw new NshHostError("INVALID_ARGS", "Expected string webdavUrl");
				}
				const trimmed = patch.webdavUrl.trim();
				patch.webdavUrl = trimmed ? normalizeWebdavEndpoint(trimmed).endpoint : "";
			}
			return snapshot(await state.update((old) => ({ ...old, ...patch })));
		},
	};
}

export function createSettingsHandlers(ctx: NshHostContext): Record<string, RpcHandler> {
	const skillsApi = skillSettings(ctx);
	const rawListSkills = skillsApi["settings.listSkills"];
	const rawUpdateSkill = skillsApi["settings.updateSkill"];
	return {
		...coreSettings(ctx),
		...skillsApi,
		"settings.listSkills": async (...args) =>
			hydrateSkillsWithUsage(ctx.agentDir, (await rawListSkills?.(...args)) as SkillCatalogEntry[]),
		"settings.updateSkill": async (...args) => {
			const updated = (await rawUpdateSkill?.(...args)) as SkillCatalogEntry;
			return hydrateSkillsWithUsage(ctx.agentDir, [updated])[0] ?? updated;
		},
		...usageSettings(ctx),
		...createModelSettings(ctx),
		...createExtensionSettings(ctx),
		...integrationSettings(ctx),
		...webdavHandlers(ctx),
		...mobileLinkHandlers(ctx),
		...quotaSettings(ctx),
	};
}
