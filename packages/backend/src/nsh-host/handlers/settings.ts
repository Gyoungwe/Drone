import { isAbsolute } from "node:path";
import {
	MAX_COMPACTION_MAX_TRIGGER_TOKENS,
	MIN_COMPACTION_MAX_TRIGGER_TOKENS,
	normalizeCompactionMaxTriggerTokens,
} from "@gyoungwe/drone-contracts";
import { readBundledExtensions } from "../../extensions/bundled";
import { resolveAntigravityAccountEmail } from "../../session-engine/antigravity-account";
import { hasDroneAgyLogin, normalizeAntigravityProviderId } from "../../session-engine/antigravity-cli-login";
import { SettingsManager } from "../../session-engine/sdk";
import { readCompactionMaxTriggerTokens, writeCompactionMaxTriggerTokens } from "../../settings/harness";
import { getSubscriptionQuota, invalidateSubscriptionQuota } from "../../settings/subscription-quota";
import { preferences } from "../state";
import {
	type AccountQuotaProviderItem,
	type AccountQuotaSnapshot,
	BOT_AVATAR_STYLES,
	type BuiltinExtensionInfo,
	type DroneSettingsSnapshot,
	type NshHostContext,
	NshHostError,
	type RpcHandler,
	type SkillCatalogEntry,
	type StatusBarItem,
} from "../types";
import { createComputerUseHandlers } from "./computer-use";
import { extensionDiscovery, type LocalExtensionRow } from "./extensions-discovery";
import { pickExtensionFolderPath, updateBuiltinExtensionEntry } from "./extensions-update";
import { createLocalEmbedHandlers } from "./local-embed";
import { mobileLinkHandlers } from "./mobile-link-handler";
import { modelHandlers } from "./models";
import { sanitizeSecretText } from "./settings-guards";
import { integrationSettings } from "./settings-integrations";
import { hydrateSkillsWithUsage, usageSettings } from "./settings-usage";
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
			const provider = normalizeAntigravityProviderId(String(rawProvider ?? ""));
			if (!ctx.backend.settings) throw new NshHostError("SERVICE_UNAVAILABLE", "Settings unavailable");
			const result = await ctx.backend.settings.syncProviderModels({ providerId: provider });
			const catalogError = await ctx.backend.settings.getCatalogError?.();
			if (result.total === 0 && catalogError) throw new Error(catalogError);
			invalidateSubscriptionQuota();
			ctx.emitEvent({ type: "auth_changed", provider: provider || undefined, action: "sync" });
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
	const discovery = extensionDiscovery(ctx);
	const { disabled } = discovery;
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
	const listDroneLocal = async () => discovery.listDroneLocal(await disabled.read());
	/** Old `local` rows (Drone-local installs) plus every Pi extension the session loads (Item #544). */
	const localFromDiscovered = async (
		discovered: Awaited<ReturnType<typeof discovery.discover>>,
	): Promise<LocalExtensionRow[]> => {
		const pi = discovered.filter((row) => row.sourceKind.startsWith("pi-") && !row.missing);
		return [
			...(await listDroneLocal()),
			...pi.map((row) => ({ ...row, source: row.source ?? row.path, loadedAt: 0 })),
		];
	};
	const listLocal = async (rawCwd?: unknown): Promise<LocalExtensionRow[]> =>
		localFromDiscovered(await discovery.discover(rawCwd));
	return {
		disabled,
		discovery,
		listBuiltin,
		listLocal,
		localFromDiscovered,
		listDroneLocal,
		packages: ctx.backend.packages,
	};
}

function createExtensionSettings(ctx: NshHostContext): Record<string, RpcHandler> {
	const { disabled, discovery, listBuiltin, listLocal, localFromDiscovered, listDroneLocal, packages } =
		extensionCatalog(ctx);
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
		const installed = (await listDroneLocal()).find((item) => item.id === result.record?.installPath);
		if (!installed) throw new Error("Extension verification failed");
		return installed;
	};
	const removeLocal = async (id: unknown) => {
		const found = (await listDroneLocal()).find((item) => item.id === id);
		if (!found || !packages) throw new NshHostError("NOT_FOUND", "Unknown local extension");
		const receipt = await packages.removePackage(found.id, "user");
		if (receipt.status !== "succeeded" || (await listDroneLocal()).some((item) => item.id === id))
			throw new Error("Extension removal failed");
		await disabled.update((ids) => ids.filter((i) => i !== found.id));
		await ctx.backend.sessions?.reloadMcpSessions?.();
	};
	return {
		"settings.setExtensionEnabled": async (id, enabled, rawCwd) => {
			if (!(await discovery.toggle(id, enabled, rawCwd)))
				throw new NshHostError("INVALID_ARGS", "Unknown or protected extension");
			await ctx.backend.sessions?.reloadMcpSessions?.();
		},
		"settings.listExtensions": async (rawCwd) => {
			const discovered = await discovery.discover(rawCwd);
			return {
				builtin: await listBuiltin(),
				local: await localFromDiscovered(discovered),
				discovered,
			};
		},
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
		"extensions.listDiscovered": discovery.discover,
		"extensions.addLocal": addLocal,
		"extensions.removeLocal": removeLocal,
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
	const readQuota = async (rawOptions?: unknown): Promise<AccountQuotaSnapshot> => {
		const force =
			rawOptions === true ||
			(Boolean(rawOptions) &&
				typeof rawOptions === "object" &&
				(rawOptions as { force?: unknown }).force === true);
		const rawProviders = (await (force ? getSubscriptionQuota({ force: true }) : getSubscriptionQuota()))
			.providers;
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

const ALLOWED_PREF_KEYS = new Set([
	"language",
	"defaultModel",
	"autoCompact",
	"compactionMaxTriggerTokens",
	"permissionMode",
	"botAvatarStyle",
	"botAvatarLiveEyes",
	"translationModel",
	"webdavUrl",
	"webdavEnabled",
]);

function parseSettingsPatchObject(rawPatch: unknown): Partial<DroneSettingsSnapshot> {
	if (rawPatch === undefined) return {};
	if (!rawPatch || typeof rawPatch !== "object" || Array.isArray(rawPatch))
		throw new NshHostError("INVALID_ARGS", "Settings patch must be a plain object");
	const proto = Object.getPrototypeOf(rawPatch);
	if (proto !== Object.prototype && proto !== null)
		throw new NshHostError("INVALID_ARGS", "Settings patch must be a plain object");
	return rawPatch as Partial<DroneSettingsSnapshot>;
}

function validateSettingsPatch(patch: Partial<DroneSettingsSnapshot>, fastBrainEnabled: unknown): void {
	if (Reflect.ownKeys(patch).some((key) => typeof key !== "string" || !ALLOWED_PREF_KEYS.has(key)))
		throw new NshHostError("INVALID_ARGS", "Unknown preference");
	if (fastBrainEnabled !== undefined && typeof fastBrainEnabled !== "boolean")
		throw new NshHostError("INVALID_ARGS", "Expected boolean");
	if (patch.botAvatarStyle !== undefined) {
		if (
			typeof patch.botAvatarStyle !== "string" ||
			!(BOT_AVATAR_STYLES as readonly string[]).includes(patch.botAvatarStyle)
		) {
			throw new NshHostError("INVALID_ARGS", "Invalid botAvatarStyle");
		}
	}
	if (patch.botAvatarLiveEyes !== undefined && typeof patch.botAvatarLiveEyes !== "boolean") {
		throw new NshHostError("INVALID_ARGS", "Expected boolean botAvatarLiveEyes");
	}
	if (patch.autoCompact !== undefined && typeof patch.autoCompact !== "boolean")
		throw new NshHostError("INVALID_ARGS", "Expected boolean autoCompact");
	if (patch.compactionMaxTriggerTokens !== undefined) {
		const normalized = normalizeCompactionMaxTriggerTokens(patch.compactionMaxTriggerTokens);
		if (normalized === undefined) {
			throw new NshHostError(
				"INVALID_ARGS",
				`compactionMaxTriggerTokens must be null, 0, or an integer in [${MIN_COMPACTION_MAX_TRIGGER_TOKENS}, ${MAX_COMPACTION_MAX_TRIGGER_TOKENS}]`,
			);
		}
		patch.compactionMaxTriggerTokens = normalized;
	}
	if (patch.permissionMode !== undefined) {
		if (patch.permissionMode !== "default" && patch.permissionMode !== "full")
			throw new NshHostError("INVALID_ARGS", "Invalid permission mode");
	}
	if (patch.webdavUrl !== undefined) {
		if (typeof patch.webdavUrl !== "string") {
			throw new NshHostError("INVALID_ARGS", "Expected string webdavUrl");
		}
		const trimmed = patch.webdavUrl.trim();
		patch.webdavUrl = trimmed ? normalizeWebdavEndpoint(trimmed).endpoint : "";
	}
}

function coreSettings(ctx: NshHostContext): Record<string, RpcHandler> {
	const state = preferences(ctx);
	const brain = taskAssistance(ctx);
	const snapshot = async ({
		fallbackBotIds: _ids,
		botAvatarOverrides: _avatarOverrides,
		...visible
	}: Awaited<ReturnType<typeof state.read>>) => {
		const fb = await brain.read();
		const webdavPasswordSet = await isWebdavPasswordSet(ctx, visible.webdavUrl);
		return {
			...visible,
			autoCompact: readPiAutoCompact(ctx, visible.autoCompact),
			compactionMaxTriggerTokens: readCompactionMaxTriggerTokens(ctx.agentDir),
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
			const { fastBrainEnabled, ...patch } = parseSettingsPatchObject(rawPatch);
			validateSettingsPatch(patch, fastBrainEnabled);
			const { compactionMaxTriggerTokens: cap, ...prefPatch } = patch;
			if (prefPatch.autoCompact !== undefined) writePiAutoCompact(ctx, prefPatch.autoCompact);
			if (cap !== undefined) writeCompactionMaxTriggerTokens(ctx.agentDir, cap);
			if (prefPatch.permissionMode !== undefined) syncRuntimePermissionMode(ctx, prefPatch.permissionMode);
			if (fastBrainEnabled !== undefined) {
				await brain.setMode(fastBrainEnabled ? "local" : null);
			}
			if (prefPatch.translationModel !== undefined) {
				await ctx.backend.models?.setTranslationModel(prefPatch.translationModel || null);
			}
			return snapshot(
				await state.update(({ compactionMaxTriggerTokens: _cap, ...old }) => ({ ...old, ...prefPatch })),
			);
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
		...createLocalEmbedHandlers(ctx),
		...createComputerUseHandlers(ctx),
		...quotaSettings(ctx),
	};
}
