import { lstatSync } from "node:fs";
import type {
	PluginsCheckUpdatesInput,
	PluginsCheckUpdatesResult,
	PluginUpdateCheckItemDto,
} from "@gyoungwe/drone-contracts/nsh-protocol";
import {
	computePreviewDigest,
	type DronePluginManifest,
	getSciencePack,
	type InstalledPluginRecord,
	makeUpstreamKey,
	type PluginInstallTransactionManager,
	parsePluginManifestFromTree,
	readSafeSourceTree,
	SCIENCE_SKILLS_BASELINE_COMMIT,
	SCIENCE_SKILLS_DEFAULT_REF,
	SCIENCE_SKILLS_REPO,
	UpstreamCommitTracker,
	type UpstreamRepoTarget,
} from "../../plugins";
import type { GrantService } from "../../plugins/grant-service";
import { canonicalizeProviderId, getTrustedProvider } from "../../plugins/provider-registry";
import { assertNoSymlinkAncestors } from "./settings-guards";
import type { SafeFetchOptions } from "./skills-fetch";

export function parseUpdateSourceFromSourceKey(sourceKey: string): {
	readonly source: string;
	readonly subPackage?: string;
} {
	if (sourceKey.startsWith("local:")) return { source: sourceKey.slice("local:".length) };
	if (sourceKey.startsWith("drone-builtin://")) return { source: sourceKey.slice("drone-builtin://".length) };
	if (sourceKey.startsWith("remote:")) return { source: sourceKey.slice("remote:".length) };
	if (sourceKey.startsWith("github:")) {
		const parts = sourceKey
			.slice("github:".length)
			.replaceAll(/^\/+|\/+$/gu, "")
			.split("/")
			.filter(Boolean);
		if (parts.length >= 3) {
			return { source: `https://github.com/${parts[0]}/${parts[1]}`, subPackage: parts.slice(2).join("/") };
		}
		if (parts.length === 2) return { source: `https://github.com/${parts[0]}/${parts[1]}` };
		return { source: parts[0] ?? "" };
	}
	return { source: sourceKey };
}

interface ResolvedPluginUpstream {
	readonly record: InstalledPluginRecord;
	readonly owner: string;
	readonly repoName: string;
	readonly repo: string;
	readonly ref: string;
	readonly currentCommit: string | null;
}

const OWNER_REPO_RE = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/u;

function parseRepoPair(raw: string): { owner: string; repoName: string; repo: string } | null {
	const match = OWNER_REPO_RE.exec(raw.trim());
	if (!match) return null;
	const [, owner = "", repoName = ""] = match;
	if (owner === "." || owner === ".." || repoName === "." || repoName === "..") return null;
	if (owner.includes("..") || repoName.includes("..")) return null;
	return { owner, repoName, repo: `${owner}/${repoName}` };
}

function resolvePluginUpstream(record: InstalledPluginRecord): ResolvedPluginUpstream | null {
	if (record.sourceKind === "local_dir") return null;
	if (record.sourceKind === "builtin_pack") {
		const pack = getSciencePack(record.pluginKey);
		if (!pack || pack.skills.length === 0) return null;
		const parsed = parseRepoPair(record.upstream?.repo ?? SCIENCE_SKILLS_REPO);
		if (!parsed) return null;
		return {
			record,
			...parsed,
			ref: record.upstream?.ref ?? SCIENCE_SKILLS_DEFAULT_REF,
			currentCommit: record.upstream?.commitSha ?? SCIENCE_SKILLS_BASELINE_COMMIT,
		};
	}
	if (record.sourceKind === "github") {
		const rawRepo =
			record.upstream?.repo ??
			(record.sourceKey.startsWith("github:")
				? record.sourceKey.slice("github:".length).split("/").slice(0, 2).join("/")
				: "");
		const parsed = parseRepoPair(rawRepo);
		if (!parsed) return null;
		return {
			record,
			...parsed,
			ref: record.upstream?.ref ?? "HEAD",
			currentCommit: record.upstream?.commitSha ?? null,
		};
	}
	return null;
}

function isCommitOutdated(currentCommit: string | null, latestCommit: string | null): boolean {
	if (!latestCommit) return false;
	if (!currentCommit) return true;
	return !latestCommit.toLowerCase().startsWith(currentCommit.toLowerCase());
}

async function checkLocalDirPluginUpdate(record: InstalledPluginRecord): Promise<PluginUpdateCheckItemDto> {
	const dirPath = record.sourceKey.startsWith("local:") ? record.sourceKey.slice("local:".length) : "";
	if (!dirPath) {
		return {
			installId: record.installId,
			pluginKey: record.pluginKey,
			repo: record.sourceKey,
			currentCommit: record.revision,
			latestCommit: null,
			updateAvailable: false,
			error: "Missing local plugin source path",
		};
	}
	try {
		const st = lstatSync(dirPath, { throwIfNoEntry: false });
		if (!st || st.isSymbolicLink() || !st.isDirectory()) {
			return {
				installId: record.installId,
				pluginKey: record.pluginKey,
				repo: record.sourceKey,
				currentCommit: record.revision,
				latestCommit: null,
				updateAvailable: false,
				error: "Local plugin directory unavailable",
			};
		}
		await assertNoSymlinkAncestors(dirPath);
		const files = await readSafeSourceTree(dirPath);
		const manifest = parsePluginManifestFromTree({
			sourceKind: "local_dir",
			sourceKey: record.sourceKey,
			files,
		});
		const latestRevision = computePreviewDigest({
			manifest,
			files,
			scope: record.scope,
			projectCwd: record.projectCwd,
		}).slice(0, 16);
		const changed = latestRevision !== record.revision;
		return {
			installId: record.installId,
			pluginKey: record.pluginKey,
			repo: record.sourceKey,
			currentCommit: record.revision,
			latestCommit: latestRevision,
			updateAvailable: changed,
			...(changed ? { commitMessage: "本地插件目录已变更，可重新同步" } : {}),
		};
	} catch (err) {
		return {
			installId: record.installId,
			pluginKey: record.pluginKey,
			repo: record.sourceKey,
			currentCommit: record.revision,
			latestCommit: null,
			updateAvailable: false,
			error: err instanceof Error ? err.message : String(err),
		};
	}
}

export async function checkPluginUpdates(
	agentDir: string,
	tx: PluginInstallTransactionManager,
	input: PluginsCheckUpdatesInput | undefined,
	deps: {
		readonly upstreamTracker?: UpstreamCommitTracker;
		readonly upstreamFetchOpts?: SafeFetchOptions;
	} = {},
): Promise<PluginsCheckUpdatesResult> {
	const reg = tx.store.read();
	const filtered = input?.installId
		? reg.plugins.filter((p) => p.installId === input.installId)
		: reg.plugins;
	const localRecords = filtered.filter((rec) => rec.sourceKind === "local_dir");
	const resolved = filtered
		.map((rec) => resolvePluginUpstream(rec))
		.filter((item): item is ResolvedPluginUpstream => item !== null);
	const checkedAt = new Date().toISOString();
	const localItems = await Promise.all(localRecords.map((rec) => checkLocalDirPluginUpdate(rec)));
	if (resolved.length === 0) return { checkedAt, items: localItems };

	const tracker = deps.upstreamTracker ?? new UpstreamCommitTracker(agentDir, deps.upstreamFetchOpts);
	const targets: UpstreamRepoTarget[] = resolved.map((r) => ({
		owner: r.owner,
		repo: r.repoName,
		ref: r.ref,
	}));
	const results = await tracker.checkMany(targets, { force: Boolean(input?.force) });

	let rateLimited = false;
	const remoteItems: PluginUpdateCheckItemDto[] = resolved.map((r) => {
		const key = makeUpstreamKey(r.owner, r.repoName, r.ref);
		const check = results.get(key);
		if (check?.rateLimited) rateLimited = true;
		const latestCommit = check?.latestCommitSha ?? null;
		return {
			installId: r.record.installId,
			pluginKey: r.record.pluginKey,
			repo: r.repo,
			currentCommit: r.currentCommit,
			latestCommit,
			updateAvailable: isCommitOutdated(r.currentCommit, latestCommit),
			...(check?.commitMessage ? { commitMessage: check.commitMessage } : {}),
			...(check?.error ? { error: check.error } : {}),
		};
	});
	return { checkedAt, ...(rateLimited ? { rateLimited: true } : {}), items: [...remoteItems, ...localItems] };
}

export async function freezeDriftedGrantsOnUpdate(
	grantService: GrantService | undefined,
	pluginKey: string,
	installId: string,
	prevManifest: DronePluginManifest,
	nextManifest: DronePluginManifest,
): Promise<number> {
	if (!grantService) return 0;
	const consumerIds = new Set<string>([
		pluginKey,
		installId,
		...prevManifest.mcpServers.map((m) => m.id),
		...nextManifest.mcpServers.map((m) => m.id),
	]);
	const seen = new Set<string>();
	const grants = [...consumerIds]
		.flatMap((cid) => grantService.listGrants({ consumerId: cid }).grants)
		.filter((g) => {
			if (seen.has(g.grantId)) return false;
			seen.add(g.grantId);
			return g.status === "active" || g.status === "paused_domain_drift";
		});
	if (grants.length === 0) return 0;

	let frozenCount = 0;
	const prevProviderIds = new Set(prevManifest.providers.map((p) => canonicalizeProviderId(p.provider)));
	const providerByCanon = new Map(nextManifest.providers.map((p) => [canonicalizeProviderId(p.provider), p]));
	for (const grant of grants) {
		const canon = canonicalizeProviderId(grant.provider);
		const provDecl = providerByCanon.get(canon);
		const providerRemoved = !provDecl && prevProviderIds.has(canon);
		const policy = getTrustedProvider(grant.provider);
		const domains = providerRemoved
			? []
			: provDecl
				? provDecl.domains
				: nextManifest.domains.length > 0 || prevManifest.domains.length > 0
					? nextManifest.domains
					: grant.domains;
		const envKeys = providerRemoved ? [] : provDecl ? provDecl.envKeys : grant.envKeys;
		const delivery = provDecl ? provDecl.delivery : grant.delivery;
		const res = await grantService.checkDeclarationAndFreeze(grant.grantId, {
			domains,
			envKeys,
			delivery,
			...(policy?.issuer ? { issuer: policy.issuer } : {}),
			...(policy?.audience ? { audience: policy.audience } : {}),
			scope: grant.scope,
		});
		if (res.drifted) frozenCount += 1;
	}
	return frozenCount;
}
