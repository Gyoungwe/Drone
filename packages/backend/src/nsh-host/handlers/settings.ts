import { isAbsolute } from "node:path";
import { readBundledExtensions } from "../../extensions/bundled";
import { getSubscriptionQuota } from "../../settings/subscription-quota";
import { privateState } from "../state";
import {
	type AccountQuotaSnapshot,
	type BuiltinExtensionInfo,
	type DroneSettingsSnapshot,
	type IntegrationToggleEntry,
	type LocalExtensionEntry,
	type MobileLinkStatus,
	type ModelInfo,
	type NshHostContext,
	NshHostError,
	type ProviderAuthInfo,
	type RpcHandler,
	type SkillCatalogEntry,
	type StatusBarItem,
} from "../types";
import { workspacePath } from "./workspace";

function createModelSettings(ctx: NshHostContext): Record<string, RpcHandler> {
	const listModels = async (): Promise<ModelInfo[]> => {
		const raw = (await ctx.backend.sessions?.listModels()) ?? [];
		const prefs = await ctx.backend.models?.getPrefs();
		const hidden = prefs?.hiddenModels ?? {};
		return raw.map((m) => ({
			provider: m.provider,
			id: m.id,
			label: m.label || m.id,
			contextWindow: 0,
			enabled: !hidden[m.provider]?.includes(m.id),
			supportsVision: m.imageInput ?? true,
		}));
	};

	return {
		"settings.listModels": listModels,
		"settings.listProviders": async (): Promise<ProviderAuthInfo[]> => {
			const providers = (await ctx.backend.settings?.listProviders()) ?? [];
			return providers.map((p) => ({
				provider: p.id,
				label: p.name || p.id,
				authKind: p.oauth ? "oauth" : "api-key",
				connected: Boolean(p.configured),
				...(typeof p.authLabel === "string" && p.authLabel ? { accountHint: p.authLabel } : {}),
			}));
		},
		"settings.toggleModelEnabled": async (rawModelId, rawEnabled): Promise<ModelInfo[]> => {
			const modelRef = String(rawModelId ?? "");
			const enabled = Boolean(rawEnabled);
			const slash = modelRef.indexOf("/");
			if (slash < 1) {
				const matches = (await listModels()).filter((m) => m.id === modelRef);
				const [match] = matches;
				if (matches.length !== 1 || !match)
					throw new NshHostError("INVALID_ARGS", "Provide provider/model id");
				await ctx.backend.models?.setModelHidden(match.provider, match.id, !enabled);
			}
			if (slash > 0 && ctx.backend.models) {
				await ctx.backend.models.setModelHidden(
					modelRef.slice(0, slash),
					modelRef.slice(slash + 1),
					!enabled,
				);
			}
			return listModels();
		},
		"settings.syncUpstreamModels": async (rawProvider) => {
			const provider = String(rawProvider ?? "");
			if (!ctx.backend.settings) throw new NshHostError("SERVICE_UNAVAILABLE", "Settings unavailable");
			const result = await ctx.backend.settings.syncProviderModels({ providerId: provider });
			const models = await listModels();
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

function createExtensionSettings(ctx: NshHostContext): Record<string, RpcHandler> {
	const builtinList: BuiltinExtensionInfo[] = readBundledExtensions(ctx.extensionRoots ?? []).map((ext) => ({
		id: ext.key,
		name: ext.name,
		version: ext.version,
		description: `Bundled Pi extension ${ext.name}`,
		enabled: true,
	}));

	const listBuiltin = async (): Promise<BuiltinExtensionInfo[]> => [...builtinList];
	const packages = ctx.backend.packages;
	const listLocal = async (): Promise<LocalExtensionEntry[]> => {
		const sources = (await packages?.listPluginSources?.()) ?? [];
		return sources
			.filter((r) => r.kind === "local")
			.map((r) => ({
				id: r.installPath,
				path: r.source,
				label: r.packageName,
				enabled: true,
				loadedAt: Date.parse(r.installedAt),
			}));
	};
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
		await ctx.backend.sessions?.reloadMcpSessions?.();
	};
	return {
		"settings.listExtensions": async () => ({ builtin: await listBuiltin(), local: await listLocal() }),
		"settings.addLocalExtension": addLocal,
		"settings.removeLocalExtension": removeLocal,
		"settings.updateBuiltinExtension": async (rawName): Promise<BuiltinExtensionInfo> => {
			const name = String(rawName ?? "");
			const found = builtinList.find((e) => e.name === name || e.id === name);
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

function createIntegrationAndQuotaSettings(ctx: NshHostContext): Record<string, RpcHandler> {
	const listIntegrations = async (): Promise<IntegrationToggleEntry[]> => {
		const snapshot = await ctx.backend.mcp?.getConfig(ctx.defaultCwd);
		if (!snapshot) return [];
		return snapshot.servers.map((srv) => ({
			id: srv.name,
			kind: "mcp" as const,
			name: srv.name,
			detail: srv.transport ?? "stdio",
			enabled: !srv.disabled,
		}));
	};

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
		"settings.listIntegrations": listIntegrations,
		"settings.toggleIntegration": async (rawId, rawEnabled): Promise<IntegrationToggleEntry> => {
			const id = String(rawId ?? "");
			const enabled = Boolean(rawEnabled);
			if (ctx.backend.mcp) {
				await ctx.backend.mcp.setServerEnabled(id, enabled, ctx.defaultCwd);
			}
			const found = (await listIntegrations()).find((i) => i.id === id);
			if (!found || found.enabled !== enabled) throw new Error("Integration not updated");
			return found;
		},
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
		...createIntegrationAndQuotaSettings(ctx),
	};
}
function coreSettings(ctx: NshHostContext): Record<string, RpcHandler> {
	const state = privateState<DroneSettingsSnapshot>(ctx, "settings", () => ({
		language: "zh",
		defaultModel: "",
		autoCompact: true,
		permissionMode: "default",
		fastBrainEnabled: false,
	}));

	return {
		"settings.get": async (): Promise<DroneSettingsSnapshot> => {
			const translationModel = await ctx.backend.models?.getTranslationModel();
			return {
				...(await state.read()),
				...(translationModel ? { translationModel } : {}),
			};
		},
		"settings.patch": async (rawPatch): Promise<DroneSettingsSnapshot> => {
			const patch = (rawPatch ?? {}) as Partial<DroneSettingsSnapshot>;
			const allowed = new Set([
				"language",
				"defaultModel",
				"autoCompact",
				"permissionMode",
				"fastBrainEnabled",
				"fastBrainModel",
				"fastBrainLatencyMs",
				"translationModel",
				"webdavUrl",
				"webdavEnabled",
			]);
			if (Object.keys(patch).some((key) => !allowed.has(key)))
				throw new NshHostError("INVALID_ARGS", "Unknown preference");
			if (patch.translationModel !== undefined) {
				await ctx.backend.models?.setTranslationModel(patch.translationModel || null);
			}
			return state.update((old) => ({ ...old, ...patch }));
		},
	};
}
function skillSettings(ctx: NshHostContext): Record<string, RpcHandler> {
	const skills = async (): Promise<SkillCatalogEntry[]> => {
		const commands = (await ctx.backend.sessions?.listSlashCommandsForCwd(ctx.defaultCwd)) ?? [];
		return commands.flatMap(({ skill }) =>
			skill
				? [
						{
							id: skill.name,
							repo: skill.repository ?? skill.source,
							name: skill.name,
							version: skill.repositoryCommit ?? "",
							summaryZh: skill.description,
							summaryEn: skill.description,
							detailMarkdown: skill.description,
							updatable: skill.source.startsWith("npm:"),
						},
					]
				: [],
		);
	};

	return {
		"settings.listSkills": skills,
		"settings.updateSkill": async (id) => {
			const entry = (await skills()).find((s) => s.id === id);
			if (!entry?.repo.startsWith("npm:"))
				throw new NshHostError("UPDATE_UNAVAILABLE", "Skill has no updatable package");
			const receipt = await ctx.backend.packages?.updatePackage(entry.repo.slice(4));
			if (receipt?.status !== "succeeded")
				throw new NshHostError("UPDATE_FAILED", "Skill package update failed");
			await ctx.backend.sessions?.reloadMcpSessions?.();
			const updated = (await skills()).find((s) => s.id === id);
			if (!updated) throw new Error("Updated skill missing");
			return updated;
		},
	};
}
