import type {
	AccountSummaryDto,
	GrantSummaryDto,
	PluginAccountStatus,
	PluginPermissionRuleDto,
	PluginScope,
	PluginsCatalogInput,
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
import {
	buildBuiltinPackManifest,
	buildPluginDetailDto,
	buildPluginPreviewResult,
	computePreviewDigest,
	type DronePluginManifest,
	filterCatalogPacks,
	getSciencePack,
	materializeBuiltinPackFiles,
	PluginInstallTransactionManager,
	parsePluginManifestFromTree,
	readPluginSkillDoc,
	readSafeSourceTree,
	type SafeSourceFile,
	SCIENCE_CATALOG_REVISION,
	type ScienceSkillFetcher,
	toInstalledSummaryDto,
	validateSourceTreeEntries,
} from "../../plugins";
import { type NshHostContext, NshHostError, type RpcHandler } from "../types";
import { assertNoSymlinkAncestors, assertNotProtectedDir } from "./settings-guards";
import { fetchRemoteSkillBundle } from "./skills-fetch";
import { resolveInstallRoots } from "./skills-plugin-source";
import { assertPathWithinRoots, isProtectedRoot, publicPath } from "./workspace";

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
	readonly sciencePackFetcher?: ScienceSkillFetcher;
}

const asObj = <T>(raw: unknown): T => (raw && typeof raw === "object" ? raw : {}) as T;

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

async function resolvePluginSource(
	ctx: NshHostContext,
	source: string,
	subPackage?: string,
	deps: PluginHandlerDeps = {},
): Promise<{ readonly manifest: DronePluginManifest; readonly files: readonly SafeSourceFile[] }> {
	const trimmed = source.trim();
	if (!trimmed) throw new NshHostError("INVALID_ARGS", "Plugin source is required");
	const builtinPack = getSciencePack(trimmed);
	if (builtinPack) {
		const materialized = await materializeBuiltinPackFiles(ctx.agentDir, builtinPack, {
			fetcher: deps.sciencePackFetcher,
			allowOfflineDegrade: !deps.sciencePackFetcher,
		});
		const manifest = buildBuiltinPackManifest(builtinPack);
		const risks = materialized.degradedReason
			? [
					...manifest.risks,
					{
						severity: "warn" as const,
						code: "SCIENCE_SKILLS_OFFLINE",
						message: materialized.degradedReason,
					},
				]
			: manifest.risks;
		return { manifest: { ...manifest, risks }, files: materialized.files };
	}

	if (/^https?:\/\//iu.test(trimmed) || /^[^/\s@]+\/[^/\s@]+@/u.test(trimmed)) {
		const bundle = await fetchRemoteSkillBundle(trimmed);
		const files = validateSourceTreeEntries(
			bundle.files.map((f) => ({ relativePath: f.relativePath, content: f.content })),
		);
		const sourceKey = bundle.sourceRepo
			? `github:${bundle.sourceRepo}${bundle.subdirPath && bundle.subdirPath !== "." ? `/${bundle.subdirPath}` : ""}`
			: `remote:${bundle.sourceUrl}`;
		return {
			manifest: parsePluginManifestFromTree({ sourceKind: "github", sourceKey, files, subPackage }),
			files,
		};
	}

	await assertNoSymlinkAncestors(trimmed);
	const realRoot = await assertPathWithinRoots(trimmed, ctx.workspaceRoots);
	assertNotProtectedDir(realRoot);
	if (isProtectedRoot(realRoot)) {
		throw new NshHostError("INVALID_PATH", "Protected directory cannot be used as plugin source");
	}
	await publicPath(ctx, realRoot, true);
	const files = await readSafeSourceTree(realRoot);
	return {
		manifest: parsePluginManifestFromTree({
			sourceKind: "local_dir",
			sourceKey: `local:${realRoot}`,
			files,
			subPackage,
		}),
		files,
	};
}

async function listPlugins(tx: PluginInstallTransactionManager, deps: PluginHandlerDeps, raw?: unknown) {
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
	if (!input.previewDigest?.trim()) {
		throw new NshHostError("INVALID_ARGS", "previewDigest is required for plugins.install");
	}
	const scope: PluginScope = input.scope === "project" ? "project" : "global";
	if (scope === "project") await resolveInstallRoots(ctx, "project", input.projectCwd);
	const { manifest, files } = await resolvePluginSource(
		ctx,
		String(input.source ?? ""),
		input.subPackage,
		deps,
	);
	const res = await tx.install({
		manifest,
		files,
		scope,
		projectCwd: input.projectCwd,
		expectedPreviewDigest: input.previewDigest,
	});
	emitChanged(ctx, scope, res.registryRevision, "installed", res.record.installId, res.record.pluginKey);
	return {
		ok: true as const,
		installId: res.record.installId,
		pluginKey: res.record.pluginKey,
		revision: res.record.revision,
		registryRevision: res.registryRevision,
		summary: toInstalledSummaryDto(res.record, { cwd: input.projectCwd }),
	};
}

async function runUpdate(
	ctx: NshHostContext,
	tx: PluginInstallTransactionManager,
	deps: PluginHandlerDeps,
	raw: unknown,
) {
	const input = asObj<PluginsUpdateInput>(raw);
	const existing = tx.store.read().plugins.find((p) => p.installId === input.installId);
	if (!existing) throw new NshHostError("NOT_FOUND", `Installed plugin not found: ${input.installId}`);
	const src = input.source ?? existing.sourceKey.replace(/^local:/u, "").replace(/^drone-builtin:\/\//u, "");
	const { manifest, files } = await resolvePluginSource(ctx, src, undefined, deps);
	const res = await tx.install({
		manifest,
		files,
		scope: existing.scope,
		projectCwd: existing.projectCwd,
		expectedPreviewDigest: input.previewDigest,
		installId: existing.installId,
	});
	emitChanged(
		ctx,
		existing.scope,
		res.registryRevision,
		"updated",
		res.record.installId,
		res.record.pluginKey,
	);
	return {
		ok: true as const,
		installId: res.record.installId,
		pluginKey: res.record.pluginKey,
		revision: res.record.revision,
		registryRevision: res.registryRevision,
		summary: toInstalledSummaryDto(res.record, { cwd: existing.projectCwd }),
	};
}

export function createPluginHandlers(
	ctx: NshHostContext,
	deps: PluginHandlerDeps = {},
): Record<string, RpcHandler> {
	const tx = new PluginInstallTransactionManager(ctx.agentDir);
	return {
		"plugins.catalog": async (raw?: unknown) => {
			const input = raw && typeof raw === "object" ? (raw as PluginsCatalogInput) : undefined;
			const installedByKey = new Map(tx.store.read().plugins.map((p) => [p.pluginKey, p.installId]));
			return { catalogRevision: SCIENCE_CATALOG_REVISION, packs: filterCatalogPacks(installedByKey, input) };
		},
		"plugins.list": (raw?: unknown) => listPlugins(tx, deps, raw),
		"plugins.getDetail": (raw: unknown) => getPluginDetail(tx, deps, raw),
		"plugins.preview": async (raw: unknown) => {
			const input = asObj<PluginsPreviewInput>(raw);
			const scope: PluginScope = input.scope === "project" ? "project" : "global";
			if (scope === "project") await resolveInstallRoots(ctx, "project", input.projectCwd);
			const { manifest, files } = await resolvePluginSource(
				ctx,
				String(input.source ?? ""),
				input.subPackage,
				deps,
			);
			const digest = computePreviewDigest({ manifest, files, scope, projectCwd: input.projectCwd });
			return buildPluginPreviewResult(
				manifest,
				digest,
				tx.store.read().plugins.find((p) => p.pluginKey === manifest.pluginKey),
			);
		},
		"plugins.install": (raw: unknown) => runInstall(ctx, tx, deps, raw),
		"plugins.update": (raw: unknown) => runUpdate(ctx, tx, deps, raw),
		"plugins.remove": async (raw: unknown) => {
			const input = asObj<PluginsRemoveInput>(raw);
			const existing = tx.store.read().plugins.find((p) => p.installId === input.installId);
			const res = await tx.remove(String(input.installId ?? ""));
			emitChanged(
				ctx,
				existing?.scope ?? "global",
				res.registryRevision,
				"removed",
				res.installId,
				existing?.pluginKey,
			);
			return { ok: true, ...res };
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
			emitChanged(
				ctx,
				existing?.scope ?? "global",
				res.registryRevision,
				"toggled",
				input.installId,
				existing?.pluginKey,
			);
			return { ok: true, installId: input.installId, ...res };
		},
		"plugins.readSkillDoc": async (raw: unknown) => {
			const input = asObj<PluginsReadSkillDocInput>(raw);
			return readPluginSkillDoc(tx.store, input.pluginKey, input.skillId, input.maxBytes);
		},
	};
}
