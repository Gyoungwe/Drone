import { isAbsolute } from "node:path";
import { readBundledExtensions } from "../../extensions/bundled";
import { mcpSettings } from "../../session-engine/mcp-settings";
import { getSubscriptionQuota } from "../../settings/subscription-quota";
import { disabledExtensions } from "../extension-state";
import { preferences } from "../state";
import {
	type AccountQuotaSnapshot,
	type BuiltinExtensionInfo,
	type DroneSettingsSnapshot,
	type IntegrationToggleEntry,
	type LocalExtensionEntry,
	type MobileLinkStatus,
	type NshHostContext,
	NshHostError,
	type RpcHandler,
	type StatusBarItem,
} from "../types";
import { modelHandlers } from "./models";
import { nativePrompt } from "./native-auth";
import { skillSettings } from "./skills";
import { taskAssistance } from "./task-assistance";
import { workspacePath } from "./workspace";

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
			return { ok: res.ok, latencyMs: Date.now() - start, message: res.ok ? "OK" : "Provider probe failed" };
		},
		"settings.mobileLinkStatus": async (): Promise<MobileLinkStatus> => ({
			enabled: false,
			connectedDevices: 0,
			accessMode: "readonly",
		}),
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
		"settings.updateBuiltinExtension": async (rawName): Promise<BuiltinExtensionInfo> => {
			const name = String(rawName ?? "");
			const found = (await listBuiltin()).find((e) => e.name === name || e.id === name);
			if (!found) throw new NshHostError("NOT_FOUND", `Builtin extension not found: ${name}`);
			if ((await packages?.updatePackage(found.name))?.status !== "succeeded")
				throw new NshHostError("UPDATE_FAILED", "Bundled extension is pinned");
			return { ...found };
		},
		"extensions.listBuiltin": listBuiltin,
		"extensions.listLocal": listLocal,
		"extensions.addLocal": addLocal,
		"extensions.removeLocal": removeLocal,
	};
}

function integrationSettings(ctx: NshHostContext): Record<string, RpcHandler> {
	const api = mcpSettings(ctx.agentDir);
	const item = (entry: ReturnType<typeof api.list>[number]): IntegrationToggleEntry => ({
		name: entry.name,
		id: entry.name,
		kind: "mcp",
		detail: `${"url" in entry.config ? "HTTP" : "stdio"} · ${entry.config.exposure ?? "codemode"}`,
		enabled: entry.config.enabled !== false,
	});
	const reload = () => ctx.backend.sessions?.reloadMcpSessions?.();
	return {
		"settings.listIntegrations": () => api.list().map(item),
		"settings.addMcpServer": async () => {
			const name = await nativePrompt({ message: "MCP · 服务器名称", visible: true });
			const url = await nativePrompt({ message: "MCP · HTTPS URL", visible: true });
			const entry = api.add(name, url);
			await reload();
			return item(entry);
		},
		"settings.removeMcpServer": async (id) => {
			api.remove(id);
			await reload();
		},
		"settings.toggleIntegration": async (id, enabled) => {
			if (typeof enabled !== "boolean") throw Error("Expected boolean");
			const entry = api.toggle(id, enabled);
			await reload();
			return item(entry);
		},
		"settings.listMcpTools": (id) =>
			api.tools(id).catch(() => {
				throw new NshHostError("MCP_UNAVAILABLE", "Tool inventory unavailable. Check /mcp");
			}),
		"settings.listConnectors": api.connectors,
		"settings.authorizeConnector": async (id) => {
			try {
				await api.authorize(
					id,
					async (url) => {
						await nativePrompt({ url });
					},
					(signal) => nativePrompt({ message: "OAuth · 回调地址" }, signal),
				);
				await reload();
			} catch {
				throw new NshHostError("AUTH_FAILED", "Connector authorization incomplete");
			}
		},
	};
}
function quotaSettings(): Record<string, RpcHandler> {
	const readQuota = async (): Promise<AccountQuotaSnapshot> => {
		const provider = (await getSubscriptionQuota()).providers.find((p) => p.groups.length);
		const buckets = provider?.groups.flatMap((g) => g.buckets);
		const short = buckets?.find((b) => b.window === "5h");
		const weekly = buckets?.find((b) => b.window === "weekly");
		if (!provider || !short || !weekly)
			throw new NshHostError("QUOTA_UNAVAILABLE", "Subscription quota unavailable");
		return {
			accountName: provider.label,
			fiveHourRemainingPct: short.remainingPercent,
			sevenDayRemainingPct: weekly.remainingPercent,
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

export function createSettingsHandlers(ctx: NshHostContext): Record<string, RpcHandler> {
	return {
		...coreSettings(ctx),
		...skillSettings(ctx),
		...createModelSettings(ctx),
		...createExtensionSettings(ctx),
		...integrationSettings(ctx),
		...quotaSettings(),
	};
}
function coreSettings(ctx: NshHostContext): Record<string, RpcHandler> {
	const state = preferences(ctx);
	const brain = taskAssistance(ctx.agentDir);
	const snapshot = async ({ fallbackBotIds: _ids, ...visible }: Awaited<ReturnType<typeof state.read>>) => ({
		...visible,
		fastBrainEnabled: (await brain.read()).mode !== null,
	});

	return {
		"settings.getFastBrain": brain.read,
		"settings.setFastBrainMode": brain.setMode,
		"settings.setFastBrainKey": brain.setKey,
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
			if (fastBrainEnabled !== undefined) {
				if (typeof fastBrainEnabled !== "boolean") throw new NshHostError("INVALID_ARGS", "Expected boolean");
				await brain.setMode(fastBrainEnabled ? "local" : null);
			}
			if (patch.translationModel !== undefined) {
				await ctx.backend.models?.setTranslationModel(patch.translationModel || null);
			}
			return snapshot(await state.update((old) => ({ ...old, ...patch })));
		},
	};
}
