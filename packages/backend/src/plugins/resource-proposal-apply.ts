import { redactSecrets } from "@gyoungwe/drone-contracts";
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
import { type ResolvedProposalTarget, resolveTrustedProposalTarget } from "./resource-proposal-whitelist";
import type { ScienceArchiveFetcher, ScienceSkillFetcher } from "./science-fetch";
import { getHostPluginSecurityContext } from "./session-skill-env";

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

export type AppliedProposalResult =
	| {
			readonly applied: true;
			readonly targetId: string;
			readonly proposalType: ResolvedProposalTarget["proposalType"];
			readonly scope: PluginScope;
			readonly reloaded: boolean;
			readonly reloadError?: string;
			readonly readyTools: readonly string[];
			readonly readySkills: readonly string[];
			readonly receipt: Record<string, unknown>;
	  }
	| {
			readonly applied: false;
			readonly error: "UNTRUSTED_PROPOSAL_TARGET";
			readonly message: string;
			readonly targetId: string;
			readonly proposalType: ResolvedProposalTarget["proposalType"];
	  };

function sanitizeReloadError(err: unknown): string {
	return redactSecrets(err instanceof Error ? err.message : String(err), undefined, "[redacted]", {
		highEntropy: false,
	}).slice(0, 200);
}

function targetFingerprintMatches(a: ResolvedProposalTarget, b: ResolvedProposalTarget): boolean {
	if (a.kind !== b.kind || a.canonicalKey !== b.canonicalKey || a.proposalType !== b.proposalType) {
		return false;
	}
	if (a.kind === "mcp" && b.kind === "mcp") {
		return (
			a.item.transport === b.item.transport &&
			a.item.url === b.item.url &&
			a.item.command === b.item.command &&
			JSON.stringify(a.item.args ?? []) === JSON.stringify(b.item.args ?? [])
		);
	}
	if (
		(a.kind === "update_plugin" && b.kind === "update_plugin") ||
		(a.kind === "update_skill" && b.kind === "update_skill")
	) {
		return a.latestCommit === b.latestCommit;
	}
	if (a.kind === "dedup" && b.kind === "dedup") {
		return a.item.id === b.item.id && a.item.relativePath === b.item.relativePath;
	}
	if (a.kind === "skill" && b.kind === "skill") {
		return a.source.id === b.source.id && a.item.installSpec === b.item.installSpec;
	}
	return true;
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
	const grantService = deps.grantService ?? getHostPluginSecurityContext(deps.agentDir)?.grantService;
	const driftedGrantsFrozen = await freezeDriftedGrantsOnUpdate(
		grantService,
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

async function runSameTurnHotReload(
	deps: ApplyProposalDeps,
	reloadCwd: string | undefined,
): Promise<{ readonly reloaded: boolean; readonly reloadError?: string }> {
	const errors: string[] = [];
	let attempted = false;
	if (deps.reloadResourceLoader) {
		attempted = true;
		try {
			await deps.reloadResourceLoader();
		} catch (err) {
			errors.push(`resourceLoader: ${sanitizeReloadError(err)}`);
		}
	}
	if (deps.reloadMcpSessions) {
		attempted = true;
		try {
			await deps.reloadMcpSessions(reloadCwd);
		} catch (err) {
			errors.push(`mcpSessions: ${sanitizeReloadError(err)}`);
		}
	}
	if (!attempted) return { reloaded: false };
	return errors.length > 0 ? { reloaded: false, reloadError: errors.join("; ") } : { reloaded: true };
}

async function executeVerifiedMutation(
	verified: ResolvedProposalTarget,
	scope: PluginScope,
	deps: ApplyProposalDeps,
): Promise<Record<string, unknown>> {
	if (verified.kind === "pack") return applyPack(verified, scope, deps);
	if (verified.kind === "skill") {
		assertProjectTrusted(deps, scope);
		const res = await createSkillInstaller(deps.nshCtx, deps.fetchOpts).installSkill({
			source: verified.item.installSpec,
			slug: verified.item.slug,
			scope,
			...(scope === "project" ? { projectCwd: deps.cwd } : {}),
			overwrite: false,
			previewOnly: false,
		});
		return { action: "skills.install", slug: res.slug, scope };
	}
	if (verified.kind === "mcp") return applyMcp(verified, scope, deps);
	if (verified.kind === "update_plugin") return applyUpdatePlugin(verified, deps);
	if (verified.kind === "update_skill") {
		const updater = createSkillRepoUpdater(deps.nshCtx, deps.fetchOpts);
		const res = (await updater["skills.update"]?.({
			ids: [verified.slug],
			targetCommit: verified.latestCommit,
			previewOnly: false,
		})) as Record<string, unknown>;
		return { action: "skills.update", slug: verified.slug, ...res };
	}
	const archived = await archiveRedundant(deps.agentDir, [verified.item.id]);
	return { action: "skills.archiveRedundant", archiveId: archived.archiveId, archived: archived.archived };
}

/** Executes the approved mutation atomically after re-validating whitelist & TOCTOU invariants, then triggers Pi-native same-turn hot-reload. */
export async function applyApprovedResourceProposal(
	target: ResolvedProposalTarget,
	effect: ContextualDecisionEffect,
	deps: ApplyProposalDeps,
): Promise<AppliedProposalResult> {
	const revalidated = resolveTrustedProposalTarget(
		deps.agentDir,
		deps.cwd,
		target.proposalType,
		target.targetId,
		{ projectTrusted: deps.projectTrusted },
	);
	if (!revalidated.ok || !targetFingerprintMatches(target, revalidated.target)) {
		return {
			applied: false,
			error: "UNTRUSTED_PROPOSAL_TARGET",
			message: revalidated.ok
				? `Target "${target.targetId}" changed between approval and execution (TOCTOU blocked)`
				: revalidated.error,
			targetId: target.targetId,
			proposalType: target.proposalType,
		};
	}
	const verified = revalidated.target;
	const scope: PluginScope =
		effect === "resource_install_project" || effect === "resource_enable_project" ? "project" : "global";
	const receipt = await executeVerifiedMutation(verified, scope, deps);
	const reloadCwd = scope === "project" ? deps.cwd : undefined;
	const { reloaded, reloadError } = await runSameTurnHotReload(deps, reloadCwd);
	return {
		applied: true,
		targetId: verified.targetId,
		proposalType: verified.proposalType,
		scope,
		reloaded,
		...(reloadError ? { reloadError } : {}),
		readyTools: [...(deps.getRegisteredTools?.() ?? [])],
		readySkills: [...(deps.getLoadedSkills?.() ?? [])],
		receipt,
	};
}
