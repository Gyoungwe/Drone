import type {
	AccountSummaryDto,
	GrantSummaryDto,
	McpReloadReceipt,
	PluginAccountStatus,
	PluginPermissionRuleDto,
	PluginScope,
	PluginsCatalogInput,
	PluginsCheckUpdatesInput,
	PluginsGetDetailInput,
	PluginsInstallInput,
	PluginsListInput,
	PluginsPreviewInput,
	PluginsReadSkillDocInput,
	PluginsRemoveInput,
	PluginsToggleInput,
	PluginsUpdateInput,
	PluginUiViewDto,
} from "@gyoungwe/drone-contracts/nsh-protocol";
import { createLogger } from "../../log";
import {
	buildBuiltinPackManifest,
	buildPluginDetailDto,
	buildPluginPreviewResult,
	computePreviewDigest,
	ensureBuiltinScienceSkillNoticesBackfilled,
	filterCatalogPacks,
	getSciencePack,
	PluginInstallTransactionManager,
	readPluginSkillDoc,
	SCIENCE_CATALOG_REVISION,
	SCIENCE_SKILLS_BASELINE_COMMIT,
	type ScienceArchiveFetcher,
	type ScienceSkillFetcher,
	toInstalledSummaryDto,
	type UpstreamCommitTracker,
} from "../../plugins";
import type { GrantService } from "../../plugins/grant-service";
import { type NshHostContext, NshHostError, type RpcHandler } from "../types";
import { resolvePluginSource } from "./plugins-source";
import { checkPluginUpdates, freezeDriftedGrantsOnUpdate } from "./plugins-updates";
import type { SafeFetchOptions } from "./skills-fetch";
import { resolveInstallRoots } from "./skills-plugin-source";

export interface PluginHandlerDeps {
	readonly accountResolver?: {
		resolve(
			pluginKey: string,
			cwd?: string,
		): Promise<{
			readonly accountStatus?: PluginAccountStatus;
			readonly accounts: readonly AccountSummaryDto[];
			readonly grants: readonly GrantSummaryDto[];
		}>;
	};
	readonly permissionResolver?: {
		resolve(
			pluginKey: string,
			installId?: string,
			cwd?: string,
		): Promise<{ readonly mtimeMs?: number; readonly rules: readonly PluginPermissionRuleDto[] }>;
	};
	readonly sidecarResolver?: {
		resolve(pluginKey: string, cwd?: string): Promise<readonly PluginUiViewDto[]>;
	};
	readonly grantService?: GrantService;
	readonly sciencePackFetcher?: ScienceSkillFetcher;
	readonly scienceArchiveFetcher?: ScienceArchiveFetcher;
	readonly upstreamTracker?: UpstreamCommitTracker;
	readonly upstreamFetchOpts?: SafeFetchOptions;
}

const asObj = <T>(raw: unknown): T => (raw && typeof raw === "object" ? raw : {}) as T;
const log = createLogger("plugins");

async function reloadPluginSessions(
	ctx: NshHostContext,
	scope: PluginScope,
	projectCwd?: string,
): Promise<McpReloadReceipt | undefined> {
	const targetCwd = scope === "project" ? projectCwd : undefined;
	try {
		ctx.backend.sessions?.invalidateSlashCommandCache?.(targetCwd);
	} catch (err) {
		log.warn("failed to invalidate slash command cache after plugin mutation", targetCwd ?? "global", {
			error: err instanceof Error ? err.message : String(err),
		});
	}
	try {
		return await ctx.backend.sessions?.reloadMcpSessions?.(targetCwd);
	} catch (err) {
		log.warn("failed to reload sessions after plugin mutation", targetCwd ?? "global", {
			error: err instanceof Error ? err.message : String(err),
		});
		return undefined;
	}
}

function emitChanged(
	ctx: NshHostContext,
	scope: PluginScope,
	revision: number,
	status: "installed" | "updated" | "removed" | "toggled",
	installId?: string,
	pluginKey?: string,
): void {
	ctx.emitEvent({
		type: "plugins.changed",
		scope,
		revision,
		...(installId ? { installId } : {}),
		...(pluginKey ? { pluginKey } : {}),
		status,
	});
}

async function listPlugins(
	ctx: NshHostContext,
	tx: PluginInstallTransactionManager,
	deps: PluginHandlerDeps,
	raw?: unknown,
) {
	await ensureBuiltinScienceSkillNoticesBackfilled(ctx.agentDir);
	const input = raw && typeof raw === "object" ? (raw as PluginsListInput) : undefined;
	const reg = tx.store.read();
	const items = await Promise.all(
		reg.plugins
			.filter((p) => input?.includeDisabled !== false || p.enabled)
			.map(async (rec) => {
				const acc = await deps.accountResolver?.resolve(rec.pluginKey, input?.cwd);
				return toInstalledSummaryDto(rec, {
					cwd: input?.cwd,
					...(acc?.accountStatus ? { accountStatus: acc.accountStatus } : {}),
				});
			}),
	);
	const ready = items.filter(
		(i) =>
			i.availability.enabledInProject &&
			i.availability.health === "healthy" &&
			(i.availability.accountStatus === "ready" || i.availability.accountStatus === "not_required"),
	).length;
	const disabled = items.filter((i) => !i.availability.enabledInProject).length;
	return {
		revision: reg.revision,
		items,
		looseComponentCount: 0,
		summary: { total: items.length, ready, disabled, needsAttention: items.length - ready - disabled },
	};
}

async function getPluginDetail(tx: PluginInstallTransactionManager, deps: PluginHandlerDeps, raw: unknown) {
	const input = asObj<PluginsGetDetailInput>(raw);
	const reg = tx.store.read();
	const rec = input.installId
		? reg.plugins.find((p) => p.installId === input.installId)
		: input.pluginKey
			? reg.plugins.find((p) => p.pluginKey === input.pluginKey)
			: undefined;
	const pack = getSciencePack(input.pluginKey ?? rec?.pluginKey ?? "");
	const manifest = rec?.manifest ?? (pack ? buildBuiltinPackManifest(pack) : undefined);
	if (!manifest) throw new NshHostError("NOT_FOUND", "Plugin not found");
	const [acc, perm, sidecars] = await Promise.all([
		deps.accountResolver?.resolve(manifest.pluginKey, input.cwd),
		deps.permissionResolver?.resolve(manifest.pluginKey, rec?.installId, input.cwd),
		deps.sidecarResolver?.resolve(manifest.pluginKey, input.cwd),
	]);
	return buildPluginDetailDto({
		rootDir: tx.store.rootDir,
		registry: reg,
		manifest,
		record: rec,
		pack,
		cwd: input.cwd,
		acc,
		perm,
		sidecars,
	});
}

async function runInstall(
	ctx: NshHostContext,
	tx: PluginInstallTransactionManager,
	deps: PluginHandlerDeps,
	raw: unknown,
) {
	const input = asObj<PluginsInstallInput>(raw);
	if (typeof input.previewDigest !== "string" || !input.previewDigest.trim()) {
		throw new NshHostError("INVALID_ARGS", "previewDigest is required for plugins.install");
	}
	const scope: PluginScope = input.scope === "project" ? "project" : "global";
	if (scope === "project") await resolveInstallRoots(ctx, "project", input.projectCwd);
	const { manifest, files, upstream } = await resolvePluginSource(
		ctx,
		String(input.source ?? ""),
		input.subPackage,
		deps,
		{ allowOfflineDegrade: false, ...(input.targetCommit ? { targetCommit: input.targetCommit } : {}) },
	);
	const res = await tx.install({
		manifest,
		files,
		scope,
		projectCwd: input.projectCwd,
		expectedPreviewDigest: input.previewDigest,
		...(upstream ? { upstream } : {}),
	});
	emitChanged(ctx, scope, res.registryRevision, "installed", res.record.installId, res.record.pluginKey);
	const reloadReceipt = await reloadPluginSessions(ctx, scope, input.projectCwd);
	return {
		ok: true as const,
		installId: res.record.installId,
		pluginKey: res.record.pluginKey,
		revision: res.record.revision,
		registryRevision: res.registryRevision,
		summary: toInstalledSummaryDto(res.record, { cwd: input.projectCwd }),
		...(reloadReceipt ? { reloadReceipt } : {}),
	};
}

export function parseUpdateSourceFromSourceKey(sourceKey: string): {
	readonly source: string;
	readonly subPackage?: string;
} {
	if (sourceKey.startsWith("local:")) return { source: sourceKey.slice("local:".length) };
	if (sourceKey.startsWith("drone-builtin://")) {
		return { source: sourceKey.slice("drone-builtin://".length) };
	}
	if (sourceKey.startsWith("remote:")) return { source: sourceKey.slice("remote:".length) };
	if (sourceKey.startsWith("github:")) {
		const rest = sourceKey.slice("github:".length).replaceAll(/^\/+|\/+$/gu, "");
		const parts = rest.split("/").filter(Boolean);
		if (parts.length >= 3) {
			return {
				source: `https://github.com/${parts[0]}/${parts[1]}`,
				subPackage: parts.slice(2).join("/"),
			};
		}
		if (parts.length === 2) {
			return { source: `https://github.com/${parts[0]}/${parts[1]}` };
		}
		return { source: rest };
	}
	return { source: sourceKey };
}

async function runUpdate(
	ctx: NshHostContext,
	tx: PluginInstallTransactionManager,
	deps: PluginHandlerDeps,
	raw: unknown,
) {
	const input = asObj<PluginsUpdateInput>(raw);
	if (typeof input.previewDigest !== "string" || !input.previewDigest.trim()) {
		throw new NshHostError("INVALID_ARGS", "previewDigest is required for plugins.update");
	}
	const existing = tx.store.read().plugins.find((p) => p.installId === input.installId);
	if (!existing) throw new NshHostError("NOT_FOUND", `Installed plugin not found: ${input.installId}`);
	const parsed = input.source ? { source: input.source } : parseUpdateSourceFromSourceKey(existing.sourceKey);
	const previousCommit =
		existing.upstream?.commitSha ??
		(existing.sourceKind === "builtin_pack" ? SCIENCE_SKILLS_BASELINE_COMMIT : undefined);
	const { manifest, files, upstream } = await resolvePluginSource(
		ctx,
		parsed.source,
		parsed.subPackage,
		deps,
		{
			allowOfflineDegrade: false,
			...(input.targetCommit ? { targetCommit: input.targetCommit } : {}),
		},
	);
	const res = await tx.install({
		manifest,
		files,
		scope: existing.scope,
		projectCwd: existing.projectCwd,
		expectedPreviewDigest: input.previewDigest,
		installId: existing.installId,
		...(upstream ? { upstream } : {}),
	});
	const driftedGrantsFrozen = await freezeDriftedGrantsOnUpdate(
		deps.grantService,
		res.record.pluginKey,
		res.record.installId,
		existing.manifest,
		manifest,
	);
	emitChanged(
		ctx,
		existing.scope,
		res.registryRevision,
		"updated",
		res.record.installId,
		res.record.pluginKey,
	);
	const reloadReceipt = await reloadPluginSessions(ctx, existing.scope, existing.projectCwd);
	const newCommit = res.record.upstream?.commitSha;
	return {
		ok: true as const,
		installId: res.record.installId,
		pluginKey: res.record.pluginKey,
		revision: res.record.revision,
		registryRevision: res.registryRevision,
		summary: toInstalledSummaryDto(res.record, { cwd: existing.projectCwd }),
		...(previousCommit ? { previousCommit } : {}),
		...(newCommit ? { newCommit } : {}),
		driftedGrantsFrozen,
		...(reloadReceipt ? { reloadReceipt } : {}),
	};
}

async function runPreview(
	ctx: NshHostContext,
	tx: PluginInstallTransactionManager,
	deps: PluginHandlerDeps,
	raw: unknown,
) {
	const input = asObj<PluginsPreviewInput>(raw);
	const scope: PluginScope = input.scope === "project" ? "project" : "global";
	if (scope === "project") await resolveInstallRoots(ctx, "project", input.projectCwd);
	const { manifest, files } = await resolvePluginSource(
		ctx,
		String(input.source ?? ""),
		input.subPackage,
		deps,
		{
			allowOfflineDegrade: !deps.sciencePackFetcher && !deps.scienceArchiveFetcher,
			...(input.targetCommit ? { targetCommit: input.targetCommit } : {}),
		},
	);
	const digest = computePreviewDigest({ manifest, files, scope, projectCwd: input.projectCwd });
	return buildPluginPreviewResult(
		manifest,
		digest,
		tx.store.read().plugins.find((p) => p.pluginKey === manifest.pluginKey),
	);
}

export function createPluginHandlers(
	ctx: NshHostContext,
	deps: PluginHandlerDeps = {},
): Record<string, RpcHandler> {
	const tx = new PluginInstallTransactionManager(ctx.agentDir);
	void ensureBuiltinScienceSkillNoticesBackfilled(ctx.agentDir);
	return {
		"plugins.catalog": async (raw?: unknown) => {
			const input = raw && typeof raw === "object" ? (raw as PluginsCatalogInput) : undefined;
			const installedByKey = new Map(tx.store.read().plugins.map((p) => [p.pluginKey, p.installId]));
			return { catalogRevision: SCIENCE_CATALOG_REVISION, packs: filterCatalogPacks(installedByKey, input) };
		},
		"plugins.list": (raw?: unknown) => listPlugins(ctx, tx, deps, raw),
		"plugins.getDetail": (raw: unknown) => getPluginDetail(tx, deps, raw),
		"plugins.preview": (raw: unknown) => runPreview(ctx, tx, deps, raw),
		"plugins.install": (raw: unknown) => runInstall(ctx, tx, deps, raw),
		"plugins.checkUpdates": (raw?: unknown) =>
			checkPluginUpdates(
				ctx.agentDir,
				tx,
				raw && typeof raw === "object" ? (raw as PluginsCheckUpdatesInput) : undefined,
				deps,
			),
		"plugins.update": (raw: unknown) => runUpdate(ctx, tx, deps, raw),
		"plugins.remove": async (raw: unknown) => {
			const input = asObj<PluginsRemoveInput>(raw);
			const existing = tx.store.read().plugins.find((p) => p.installId === input.installId);
			const res = await tx.remove(String(input.installId ?? ""));
			const scope = existing?.scope ?? "global";
			emitChanged(ctx, scope, res.registryRevision, "removed", res.installId, existing?.pluginKey);
			const reloadReceipt = await reloadPluginSessions(ctx, scope, existing?.projectCwd);
			return { ok: true, ...res, ...(reloadReceipt ? { reloadReceipt } : {}) };
		},
		"plugins.toggle": async (raw: unknown) => {
			const input = asObj<PluginsToggleInput>(raw);
			const existing = tx.store.read().plugins.find((p) => p.installId === input.installId);
			const res = await tx.toggle({
				installId: String(input.installId ?? ""),
				enabled: Boolean(input.enabled),
				cwd: input.cwd,
				skillId: input.skillId,
			});
			const scope = existing?.scope ?? "global";
			emitChanged(ctx, scope, res.registryRevision, "toggled", input.installId, existing?.pluginKey);
			const reloadReceipt = await reloadPluginSessions(
				ctx,
				scope === "project" || (!input.skillId && Boolean(input.cwd)) ? "project" : "global",
				scope === "project" ? existing?.projectCwd : input.cwd,
			);
			return { ok: true, installId: input.installId, ...res, ...(reloadReceipt ? { reloadReceipt } : {}) };
		},
		"plugins.readSkillDoc": async (raw: unknown) => {
			const input = asObj<PluginsReadSkillDocInput>(raw);
			return readPluginSkillDoc(tx.store, input.pluginKey, input.skillId, input.maxBytes);
		},
	};
}
