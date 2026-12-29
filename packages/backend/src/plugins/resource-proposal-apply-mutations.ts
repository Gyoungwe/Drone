import type { PluginScope, ResourceSourceOrigin } from "@gyoungwe/drone-contracts/nsh-protocol";
import { installCatalogConnector } from "../nsh-host/handlers/connectors-catalog-install";
import { resolvePluginSource } from "../nsh-host/handlers/plugins-source";
import {
	freezeDriftedGrantsOnUpdate,
	parseUpdateSourceFromSourceKey,
} from "../nsh-host/handlers/plugins-updates";
import { createSkillInstaller } from "../nsh-host/handlers/skills-install";
import { createSkillRepoUpdater } from "../nsh-host/handlers/skills-repo-update";
import { NshHostError } from "../nsh-host/types";
import {
	extractMcpServers,
	type McpJsonTarget,
	readMcpJsonStrict,
	trustedProjectMcpTarget,
	updateMcpJson,
} from "../session-engine/mcp-json-store";
import {
	computePreviewDigest,
	type ExpectedExistingPlugin,
	PluginInstallTransactionManager,
} from "./install-transaction";
import { archiveRedundant } from "./redundancy-archive";
import type { ApplyProposalDeps, FailedProposalItem } from "./resource-proposal-apply";
import { assertMcpEntryMatchesBinding, assertPackBindingCurrent } from "./resource-proposal-binding";
import type { ResolvedProposalTarget } from "./resource-proposal-whitelist";
import { getHostPluginSecurityContext } from "./session-skill-env";

export interface MutationOutcome {
	readonly applied: boolean;
	readonly receipt: Record<string, unknown>;
	readonly effectiveScope?: PluginScope;
	readonly effectiveProjectCwd?: string;
	readonly sourceOrigin?: ResourceSourceOrigin;
	readonly bundleSha256?: string;
	readonly failedItems?: readonly FailedProposalItem[];
	readonly failureCode?: "APPLY_FAILED" | "NO_MATCHING_ITEMS" | "ALREADY_UP_TO_DATE";
	readonly failureMessage?: string;
}

function assertProjectTrusted(deps: ApplyProposalDeps, scope: PluginScope): void {
	if (scope === "project" && !deps.projectTrusted) {
		throw new NshHostError("UNTRUSTED_PROJECT", "Project is not trusted for project-scoped installation");
	}
}

function assertNotAborted(signal: AbortSignal | undefined, targetId: string): void {
	if (signal?.aborted) {
		throw new NshHostError("CANCELLED", `Proposal "${targetId}" was cancelled before disk commit.`);
	}
}

async function installResolvedSource(
	tx: PluginInstallTransactionManager,
	resolved: Awaited<ReturnType<typeof resolvePluginSource>>,
	scope: PluginScope,
	projectCwd: string | undefined,
	installId?: string,
	expectedExisting?: ExpectedExistingPlugin,
) {
	const digest = computePreviewDigest({
		manifest: resolved.manifest,
		files: resolved.files,
		scope,
		projectCwd,
	});
	return tx.install({
		manifest: resolved.manifest,
		files: resolved.files,
		scope,
		projectCwd,
		expectedPreviewDigest: digest,
		...(installId ? { installId } : {}),
		...(expectedExisting ? { expectedExisting } : {}),
		...(resolved.upstream ? { upstream: resolved.upstream } : {}),
	});
}

async function applyPack(
	target: Extract<ResolvedProposalTarget, { kind: "pack" }>,
	scope: PluginScope,
	deps: ApplyProposalDeps,
): Promise<MutationOutcome> {
	assertProjectTrusted(deps, scope);
	const tx = new PluginInstallTransactionManager(deps.agentDir);
	if (target.proposalType === "enable_existing" && target.installedRecord) {
		assertPackBindingCurrent(tx.store.read().plugins, target.approvalBinding);
		if (target.installedRecord.scope === "project" && scope === "global") {
			throw new NshHostError(
				"APPROVAL_BINDING_DRIFT",
				"Project-scoped plugin cannot be enabled globally without re-preview.",
			);
		}
		const res = await tx.toggle({
			installId: target.installedRecord.installId,
			enabled: true,
			...(scope === "project" ? { cwd: deps.cwd } : { clearProjectDisableCwd: deps.cwd }),
			expectedRevision: target.approvalBinding.revision,
			expectedVersion: target.approvalBinding.version,
			expectedScope: target.approvalBinding.scope,
			expectedProjectCwd: target.approvalBinding.projectCwd ?? "",
			expectedEnabled: target.installedRecord.enabled,
			expectedDisabledProjects: target.installedRecord.disabledProjects,
		});
		const effectiveScope: PluginScope = scope === "project" ? "project" : res.scope;
		const effectiveProjectCwd = effectiveScope === "project" ? (res.projectCwd ?? deps.cwd) : undefined;
		return {
			applied: true,
			effectiveScope,
			...(effectiveProjectCwd ? { effectiveProjectCwd } : {}),
			receipt: { action: "plugins.toggle", installId: target.installedRecord.installId, ...res },
		};
	}
	const resolved = await resolvePluginSource(
		deps.nshCtx,
		target.pack.packId,
		undefined,
		{
			sciencePackFetcher: deps.sciencePackFetcher,
			scienceArchiveFetcher: deps.scienceArchiveFetcher,
			upstreamFetchOpts: deps.fetchOpts,
			localPluginRoots: deps.localPluginRoots,
		},
		{ allowOfflineDegrade: false },
	);
	assertNotAborted(deps.signal, target.targetId);
	const res = await installResolvedSource(tx, resolved, scope, scope === "project" ? deps.cwd : undefined);
	return packReceipt(
		"plugins.install",
		res,
		{
			...(resolved.sourceOrigin ? { sourceOrigin: resolved.sourceOrigin } : {}),
			...(resolved.bundleSha256 ? { bundleSha256: resolved.bundleSha256 } : {}),
		},
		resolved.sourceOrigin,
		resolved.bundleSha256,
	);
}

async function enableExistingMcp(
	target: Extract<ResolvedProposalTarget, { kind: "mcp" }>,
	scope: PluginScope,
	deps: ApplyProposalDeps,
): Promise<MutationOutcome> {
	const binding = target.approvalBinding;
	const serverName = binding.installId ?? target.item.serverName;
	if (binding.scope === "project" && scope === "global") {
		throw new NshHostError(
			"APPROVAL_BINDING_DRIFT",
			`Project-scoped MCP "${serverName}" cannot be enabled globally; please re-preview.`,
		);
	}
	const projTarget = () =>
		trustedProjectMcpTarget(
			deps.agentDir,
			deps.cwd,
			deps.projectTrusted,
			(msg) => new NshHostError("UNTRUSTED_PROJECT", msg),
		);
	if (binding.scope === "global" && scope === "project") {
		const globalDoc = await readMcpJsonStrict({ scope: "global", agentDir: deps.agentDir });
		const verified = assertMcpEntryMatchesBinding(
			serverName,
			"global",
			extractMcpServers(globalDoc).servers[serverName],
			binding,
		);
		await updateMcpJson(projTarget(), (servers) => ({
			...servers,
			[serverName]: { ...verified, enabled: true },
		}));
		return { applied: true, receipt: { action: "mcp.enable", serverName, scope, binding } };
	}
	const mcpTarget: McpJsonTarget =
		scope === "project" ? projTarget() : { scope: "global", agentDir: deps.agentDir };
	await updateMcpJson(mcpTarget, (servers) => {
		const verified = assertMcpEntryMatchesBinding(
			serverName,
			scope,
			servers[serverName],
			binding,
			scope === "project" ? deps.cwd : undefined,
		);
		return { ...servers, [serverName]: { ...verified, enabled: true } };
	});
	return { applied: true, receipt: { action: "mcp.enable", serverName, scope, binding } };
}

async function applyMcp(
	target: Extract<ResolvedProposalTarget, { kind: "mcp" }>,
	scope: PluginScope,
	deps: ApplyProposalDeps,
): Promise<MutationOutcome> {
	assertProjectTrusted(deps, scope);
	if (target.proposalType === "enable_existing") return enableExistingMcp(target, scope, deps);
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
	return {
		applied: true,
		receipt: { action: "mcp.install", serverName: res.serverName, exposure: res.exposure, scope },
	};
}

function packReceipt(
	action: string,
	res: Awaited<ReturnType<typeof installResolvedSource>>,
	extra?: Record<string, unknown>,
	sourceOrigin?: ResourceSourceOrigin,
	bundleSha256?: string,
): MutationOutcome {
	return {
		applied: true as const,
		effectiveScope: res.record.scope,
		...(res.record.projectCwd ? { effectiveProjectCwd: res.record.projectCwd } : {}),
		...(sourceOrigin ? { sourceOrigin } : {}),
		...(bundleSha256 ? { bundleSha256 } : {}),
		receipt: {
			action,
			installId: res.record.installId,
			pluginKey: res.record.pluginKey,
			scope: res.record.scope,
			...(res.record.projectCwd ? { projectCwd: res.record.projectCwd } : {}),
			revision: res.record.revision,
			registryRevision: res.registryRevision,
			...extra,
		},
	};
}

async function applyLocalAg(
	target: Extract<ResolvedProposalTarget, { kind: "local_ag" }>,
	scope: PluginScope,
	deps: ApplyProposalDeps,
): Promise<MutationOutcome> {
	assertProjectTrusted(deps, scope);
	const resolved = await resolvePluginSource(deps.nshCtx, target.localAg.dirPath, undefined, {
		upstreamFetchOpts: deps.fetchOpts,
	});
	assertNotAborted(deps.signal, target.targetId);
	const res = await installResolvedSource(
		new PluginInstallTransactionManager(deps.agentDir),
		resolved,
		scope,
		scope === "project" ? deps.cwd : undefined,
	);
	const origin: ResourceSourceOrigin = resolved.sourceOrigin ?? "local_ag";
	return packReceipt("plugins.install_local_ag", res, { sourceOrigin: origin }, origin);
}

async function applyUpdatePlugin(
	target: Extract<ResolvedProposalTarget, { kind: "update_plugin" }>,
	deps: ApplyProposalDeps,
): Promise<MutationOutcome> {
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
			localPluginRoots: deps.localPluginRoots,
		},
		{ allowOfflineDegrade: false, targetCommit: target.latestCommit },
	);
	assertNotAborted(deps.signal, target.targetId);
	const res = await installResolvedSource(
		tx,
		resolved,
		target.record.scope,
		target.record.projectCwd,
		target.record.installId,
		{
			activeRevision: target.record.activeRevision,
			version: target.record.manifest.version,
			scope: target.record.scope,
			projectCwd: target.record.projectCwd,
		},
	);
	const grantService = deps.grantService ?? getHostPluginSecurityContext(deps.agentDir)?.grantService;
	const driftedGrantsFrozen = await freezeDriftedGrantsOnUpdate(
		grantService,
		res.record.pluginKey,
		res.record.installId,
		target.record.manifest,
		resolved.manifest,
	);
	return packReceipt(
		"plugins.update",
		res,
		{
			newCommit: res.record.upstream?.commitSha ?? target.latestCommit,
			driftedGrantsFrozen,
			...(resolved.sourceOrigin ? { sourceOrigin: resolved.sourceOrigin } : {}),
			...(resolved.bundleSha256 ? { bundleSha256: resolved.bundleSha256 } : {}),
		},
		resolved.sourceOrigin,
		resolved.bundleSha256,
	);
}

async function applyUpdateSkill(
	verified: Extract<ResolvedProposalTarget, { kind: "update_skill" }>,
	deps: ApplyProposalDeps,
): Promise<MutationOutcome> {
	const updater = createSkillRepoUpdater(deps.nshCtx, deps.fetchOpts);
	const res = (await updater["skills.update"]?.({
		ids: [verified.slug],
		targetCommit: verified.latestCommit,
		previewOnly: false,
	})) as {
		updated?: readonly string[];
		skipped?: readonly string[];
		failed?: ReadonlyArray<{ name: string; error: string }>;
	};
	const updated = Array.isArray(res?.updated) ? res.updated : [];
	const skipped = Array.isArray(res?.skipped) ? res.skipped : [];
	const failed = Array.isArray(res?.failed) ? res.failed : [];
	const receipt = { action: "skills.update", slug: verified.slug, ...res };
	if (updated.length === 0 && skipped.length === 0 && failed.length === 0) {
		return {
			applied: false,
			receipt,
			failureCode: "NO_MATCHING_ITEMS",
			failureMessage: `Skill "${verified.slug}" matched no installed updatable skill.`,
			failedItems: [{ name: verified.slug, error: "No matching installed skill found" }],
		};
	}
	if (updated.length === 0 && skipped.length > 0 && failed.length === 0) {
		return {
			applied: false,
			receipt,
			failureCode: "ALREADY_UP_TO_DATE",
			failureMessage: `Skill "${verified.slug}" is already at commit ${verified.latestCommit}.`,
		};
	}
	if (failed.length > 0 && updated.length === 0) {
		return {
			applied: false,
			receipt,
			failureCode: "APPLY_FAILED",
			failureMessage: failed.map((f) => `${f.name}: ${f.error}`).join("; "),
			failedItems: failed,
		};
	}
	return { applied: true, receipt, ...(failed.length > 0 ? { failedItems: failed } : {}) };
}

export async function executeVerifiedMutation(
	verified: ResolvedProposalTarget,
	scope: PluginScope,
	deps: ApplyProposalDeps,
): Promise<MutationOutcome> {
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
		return { applied: true, receipt: { action: "skills.install", slug: res.slug, scope } };
	}
	if (verified.kind === "mcp") return applyMcp(verified, scope, deps);
	if (verified.kind === "local_ag") return applyLocalAg(verified, scope, deps);
	if (verified.kind === "update_plugin") return applyUpdatePlugin(verified, deps);
	if (verified.kind === "update_skill") return applyUpdateSkill(verified, deps);
	const archived = await archiveRedundant(deps.agentDir, [verified.item.id], { cwd: deps.cwd });
	return {
		applied: true,
		receipt: {
			action: "skills.archiveRedundant",
			archiveId: archived.archiveId,
			archived: archived.archived,
		},
	};
}
