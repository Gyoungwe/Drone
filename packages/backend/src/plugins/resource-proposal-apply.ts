import type { ContextualDecisionEffect, PluginScope } from "@gyoungwe/drone-contracts/nsh-protocol";
import { installCatalogConnector } from "../nsh-host/handlers/connectors-catalog-install";
import { resolvePluginSource } from "../nsh-host/handlers/plugins-source";
import {
	freezeDriftedGrantsOnUpdate,
	parseUpdateSourceFromSourceKey,
} from "../nsh-host/handlers/plugins-updates";
import type { SafeFetchOptions } from "../nsh-host/handlers/skills-fetch";
import { createSkillInstaller } from "../nsh-host/handlers/skills-install";
import { createSkillRepoUpdater } from "../nsh-host/handlers/skills-repo-update";
import type { NshHostContext } from "../nsh-host/types";
import { NshHostError } from "../nsh-host/types";
import { type McpJsonTarget, trustedProjectMcpTarget, updateMcpJson } from "../session-engine/mcp-json-store";
import type { GrantService } from "./grant-service";
import { computePreviewDigest, PluginInstallTransactionManager } from "./install-transaction";
import { archiveRedundant } from "./redundancy-archive";
import type { ResolvedProposalTarget } from "./resource-proposal-whitelist";
import type { ScienceArchiveFetcher, ScienceSkillFetcher } from "./science-fetch";

export interface ApplyProposalDeps {
	readonly agentDir: string;
	readonly cwd: string;
	readonly projectTrusted: boolean;
	readonly nshCtx: NshHostContext;
	readonly reloadResourceLoader?: () => Promise<void>;
	readonly reloadMcpSessions?: (cwd?: string) => Promise<void>;
	readonly getLoadedSkills?: () => readonly string[];
	readonly getRegisteredTools?: () => readonly string[];
	readonly fetchOpts?: SafeFetchOptions;
	readonly grantService?: GrantService;
	readonly sciencePackFetcher?: ScienceSkillFetcher;
	readonly scienceArchiveFetcher?: ScienceArchiveFetcher;
}

export interface AppliedProposalResult {
	readonly applied: true;
	readonly targetId: string;
	readonly proposalType: ResolvedProposalTarget["proposalType"];
	readonly scope: PluginScope;
	readonly reloaded: boolean;
	readonly readyTools: readonly string[];
	readonly readySkills: readonly string[];
	readonly receipt: Record<string, unknown>;
}

function assertProjectTrusted(deps: ApplyProposalDeps, scope: PluginScope): void {
	if (scope === "project" && !deps.projectTrusted) {
		throw new NshHostError("UNTRUSTED_PROJECT", "Project is not trusted for project-scoped installation");
	}
}

async function applyPack(
	target: Extract<ResolvedProposalTarget, { kind: "pack" }>,
	scope: PluginScope,
	deps: ApplyProposalDeps,
): Promise<Record<string, unknown>> {
	assertProjectTrusted(deps, scope);
	const tx = new PluginInstallTransactionManager(deps.agentDir);
	if (target.proposalType === "enable_existing" && target.installedRecord) {
		const res = await tx.toggle({
			installId: target.installedRecord.installId,
			enabled: true,
			...(scope === "project" ? { cwd: deps.cwd } : {}),
		});
		return { action: "plugins.toggle", installId: target.installedRecord.installId, ...res };
	}
	const resolved = await resolvePluginSource(
		deps.nshCtx,
		target.pack.packId,
		undefined,
		{
			sciencePackFetcher: deps.sciencePackFetcher,
			scienceArchiveFetcher: deps.scienceArchiveFetcher,
			upstreamFetchOpts: deps.fetchOpts,
		},
		{ allowOfflineDegrade: false },
	);
	const digest = computePreviewDigest({
		manifest: resolved.manifest,
		files: resolved.files,
		scope,
		projectCwd: scope === "project" ? deps.cwd : undefined,
	});
	const res = await tx.install({
		manifest: resolved.manifest,
		files: resolved.files,
		scope,
		projectCwd: scope === "project" ? deps.cwd : undefined,
		expectedPreviewDigest: digest,
		...(resolved.upstream ? { upstream: resolved.upstream } : {}),
	});
	return {
		action: "plugins.install",
		installId: res.record.installId,
		pluginKey: res.record.pluginKey,
		revision: res.record.revision,
		registryRevision: res.registryRevision,
	};
}

async function applyMcp(
	target: Extract<ResolvedProposalTarget, { kind: "mcp" }>,
	scope: PluginScope,
	deps: ApplyProposalDeps,
): Promise<Record<string, unknown>> {
	assertProjectTrusted(deps, scope);
	if (target.proposalType === "enable_existing") {
		const mcpTarget: McpJsonTarget =
			scope === "project"
				? trustedProjectMcpTarget(
						deps.agentDir,
						deps.cwd,
						deps.projectTrusted,
						(msg) => new NshHostError("UNTRUSTED_PROJECT", msg),
					)
				: { scope: "global", agentDir: deps.agentDir };
		const serverName = target.item.serverName;
		await updateMcpJson(mcpTarget, (servers) => {
			const prev =
				servers[serverName] && typeof servers[serverName] === "object"
					? (servers[serverName] as Record<string, unknown>)
					: {};
			return { ...servers, [serverName]: { ...prev, enabled: true } };
		});
		return { action: "mcp.enable", serverName, scope };
	}
	const res = await installCatalogConnector(deps.nshCtx, {
		id: target.item.id,
		name: target.item.serverName,
		transport: target.item.transport,
		...(target.item.url ? { url: target.item.url } : {}),
		...(target.item.command ? { command: target.item.command } : {}),
		...(target.item.args ? { args: [...target.item.args] } : {}),
		sourceId: "biocontext-registry",
		toolCount: target.item.toolCount,
		scope,
		...(scope === "project" ? { cwd: deps.cwd } : {}),
	});
	return { action: "mcp.install", serverName: res.serverName, exposure: res.exposure, scope };
}

async function applyUpdatePlugin(
	target: Extract<ResolvedProposalTarget, { kind: "update_plugin" }>,
	deps: ApplyProposalDeps,
): Promise<Record<string, unknown>> {
	const tx = new PluginInstallTransactionManager(deps.agentDir);
	const parsed = parseUpdateSourceFromSourceKey(target.record.sourceKey);
	const resolved = await resolvePluginSource(
		deps.nshCtx,
		parsed.source,
		parsed.subPackage,
		{
			sciencePackFetcher: deps.sciencePackFetcher,
			scienceArchiveFetcher: deps.scienceArchiveFetcher,
			upstreamFetchOpts: deps.fetchOpts,
		},
		{ allowOfflineDegrade: false, targetCommit: target.latestCommit },
	);
	const digest = computePreviewDigest({
		manifest: resolved.manifest,
		files: resolved.files,
		scope: target.record.scope,
		projectCwd: target.record.projectCwd,
	});
	const res = await tx.install({
		manifest: resolved.manifest,
		files: resolved.files,
		scope: target.record.scope,
		projectCwd: target.record.projectCwd,
		expectedPreviewDigest: digest,
		installId: target.record.installId,
		...(resolved.upstream ? { upstream: resolved.upstream } : {}),
	});
	const driftedGrantsFrozen = await freezeDriftedGrantsOnUpdate(
		deps.grantService,
		res.record.pluginKey,
		res.record.installId,
		target.record.manifest,
		resolved.manifest,
	);
	return {
		action: "plugins.update",
		installId: res.record.installId,
		pluginKey: res.record.pluginKey,
		revision: res.record.revision,
		newCommit: res.record.upstream?.commitSha ?? target.latestCommit,
		driftedGrantsFrozen,
	};
}

/** Executes the approved mutation atomically and immediately triggers Pi-native same-turn hot-reload. */
export async function applyApprovedResourceProposal(
	target: ResolvedProposalTarget,
	effect: ContextualDecisionEffect,
	deps: ApplyProposalDeps,
): Promise<AppliedProposalResult> {
	const scope: PluginScope =
		effect === "resource_install_project" || effect === "resource_enable_project" ? "project" : "global";
	let receipt: Record<string, unknown>;
	if (target.kind === "pack") {
		receipt = await applyPack(target, scope, deps);
	} else if (target.kind === "skill") {
		assertProjectTrusted(deps, scope);
		const res = await createSkillInstaller(deps.nshCtx, deps.fetchOpts).installSkill({
			source: target.item.installSpec,
			slug: target.item.slug,
			scope,
			...(scope === "project" ? { projectCwd: deps.cwd } : {}),
			overwrite: false,
			previewOnly: false,
		});
		receipt = { action: "skills.install", slug: res.slug, scope };
	} else if (target.kind === "mcp") {
		receipt = await applyMcp(target, scope, deps);
	} else if (target.kind === "update_plugin") {
		receipt = await applyUpdatePlugin(target, deps);
	} else if (target.kind === "update_skill") {
		const updater = createSkillRepoUpdater(deps.nshCtx, deps.fetchOpts);
		const res = (await updater["skills.update"]?.({ ids: [target.slug], previewOnly: false })) as Record<
			string,
			unknown
		>;
		receipt = { action: "skills.update", slug: target.slug, ...res };
	} else {
		const archived = await archiveRedundant(deps.agentDir, [target.item.id]);
		receipt = {
			action: "skills.archiveRedundant",
			archiveId: archived.archiveId,
			archived: archived.archived,
		};
	}

	const reloadCwd = scope === "project" ? deps.cwd : undefined;
	await deps.reloadResourceLoader?.();
	await deps.reloadMcpSessions?.(reloadCwd);
	const readySkills = [...(deps.getLoadedSkills?.() ?? [])];
	const readyTools = [...(deps.getRegisteredTools?.() ?? [])];
	return {
		applied: true,
		targetId: target.targetId,
		proposalType: target.proposalType,
		scope,
		reloaded: true,
		readyTools,
		readySkills,
		receipt,
	};
}
