import type {
	GrantSummaryDto,
	PluginAccountStatus,
	PluginConsumerKind,
} from "@gyoungwe/drone-contracts/nsh-protocol";
import { canonicalizeProviderId } from "../../plugins/provider-registry";
import { type InstalledPluginRecord, PluginRegistryStore } from "../../plugins/registry";
import { getSciencePack } from "../../plugins/science-packs";
import { areSameProjectPathsSync } from "../../project/project-path";
import { NshHostError } from "../types";
import type { PluginHandlerDeps } from "./plugins";
import type { PluginAccountsDeps } from "./plugins-accounts";

export function findInstalledPlugin(
	agentDir: string,
	consumerId: string,
	projectCwd?: string,
): InstalledPluginRecord | undefined {
	const trimmed = consumerId.trim();
	if (!trimmed) return undefined;
	const plugins = new PluginRegistryStore(agentDir).read().plugins;
	const byId = plugins.find((p) => p.installId === trimmed);
	if (byId) return byId;
	const byKey = plugins.filter((p) => p.pluginKey === trimmed);
	if (byKey.length === 0) return undefined;
	if (projectCwd?.trim()) {
		const proj = byKey.find(
			(p) => p.scope === "project" && p.projectCwd && areSameProjectPathsSync(p.projectCwd, projectCwd),
		);
		if (proj) return proj;
	}
	return byKey.find((p) => p.scope === "global") ?? byKey[0];
}

export function resolveDefaultGrantScope(
	agentDir: string,
	consumerId: string | undefined,
	explicit: "global" | "project" | undefined,
	projectCwd: string | undefined,
): "global" | "project" {
	if (explicit === "global" || explicit === "project") return explicit;
	if (consumerId) {
		const rec = findInstalledPlugin(agentDir, consumerId, projectCwd);
		if (rec) return rec.scope;
		if (getSciencePack(consumerId)) return "global";
	}
	return projectCwd?.trim() ? "project" : "global";
}

export function assertPluginGrantScopeAllowed(input: {
	readonly agentDir: string;
	readonly consumerKind: PluginConsumerKind;
	readonly consumerId: string | undefined;
	readonly scope: "global" | "project";
	readonly projectCwd: string | undefined;
	readonly requireInstalled?: boolean;
}): void {
	if (input.scope === "project" && !input.projectCwd?.trim()) {
		throw new NshHostError("INVALID_ARGS", "projectCwd is required for project-scoped grants");
	}
	if (input.consumerKind !== "plugin" || !input.consumerId) return;
	const rec = findInstalledPlugin(input.agentDir, input.consumerId, input.projectCwd);
	if (!rec) {
		if (input.requireInstalled) {
			throw new NshHostError("NOT_FOUND", `Plugin not installed: ${input.consumerId}`);
		}
		return;
	}
	if (rec.scope !== "project") return;
	if (input.scope !== "project") {
		throw new NshHostError(
			"INVALID_ARGS",
			`Project-scoped plugin "${rec.pluginKey}" cannot be granted global scope`,
		);
	}
	if (rec.projectCwd && (!input.projectCwd || !areSameProjectPathsSync(rec.projectCwd, input.projectCwd))) {
		throw new NshHostError(
			"INVALID_ARGS",
			`Project-scoped plugin "${rec.pluginKey}" is bound to a different project`,
		);
	}
}

export function normalizeConsumerId(agentDir: string, rawConsumerId: string | undefined): string | undefined {
	const trimmed = rawConsumerId?.trim();
	if (!trimmed) return undefined;
	const plugins = new PluginRegistryStore(agentDir).read().plugins;
	const byId = plugins.find((p) => p.installId === trimmed);
	if (byId) {
		const siblingCount = plugins.filter((p) => p.pluginKey === byId.pluginKey).length;
		return siblingCount > 1 ? byId.installId : byId.pluginKey;
	}
	return trimmed;
}

export function resolveSwitchTarget(input: {
	readonly agentDir: string;
	readonly grantService: PluginAccountsDeps["grantService"];
	readonly provider: string;
	readonly consumerKind: PluginConsumerKind;
	readonly rawConsumerId: string;
	readonly explicitScope?: "global" | "project";
	readonly projectCwd?: string;
}): { readonly targetConsumerId: string; readonly resolvedScope: "global" | "project" } {
	const normalized = normalizeConsumerId(input.agentDir, input.rawConsumerId) ?? input.rawConsumerId;
	const direct = input.grantService.listGrants({
		provider: input.provider,
		consumerKind: input.consumerKind,
		consumerId: input.rawConsumerId,
		projectCwd: input.projectCwd,
	}).grants;
	const targetConsumerId = direct.length > 0 ? input.rawConsumerId : normalized;
	const installed = findInstalledPlugin(input.agentDir, input.rawConsumerId, input.projectCwd);
	const relatedIds = new Set<string>([input.rawConsumerId, targetConsumerId]);
	if (installed) {
		relatedIds.add(installed.installId);
		if (installed.scope === "global" || input.rawConsumerId === installed.pluginKey) {
			relatedIds.add(installed.pluginKey);
		}
	}
	for (const cid of relatedIds) {
		const paused = input.grantService
			.listGrants({ provider: input.provider, consumerKind: input.consumerKind, consumerId: cid })
			.grants.some((g) => g.status === "paused_domain_drift");
		if (paused) {
			throw new NshHostError("GRANT_PAUSED", "Grant is paused due to domain drift and must be resigned");
		}
	}
	const existing =
		targetConsumerId === input.rawConsumerId
			? direct
			: input.grantService.listGrants({
					provider: input.provider,
					consumerKind: input.consumerKind,
					consumerId: targetConsumerId,
					projectCwd: input.projectCwd,
				}).grants;
	const sameProj = (g: GrantSummaryDto) =>
		g.scope === "project" &&
		Boolean(g.projectCwd && input.projectCwd) &&
		areSameProjectPathsSync(g.projectCwd ?? "", input.projectCwd ?? "");
	const hasMatchingProject = Boolean(input.projectCwd?.trim()) && existing.some(sameProj);
	const resolvedScope =
		input.explicitScope ??
		(hasMatchingProject
			? "project"
			: resolveDefaultGrantScope(input.agentDir, targetConsumerId, undefined, input.projectCwd));
	const hasExactTarget = existing.some((g) =>
		resolvedScope === "global" ? g.scope === "global" : sameProj(g),
	);
	assertPluginGrantScopeAllowed({
		agentDir: input.agentDir,
		consumerKind: input.consumerKind,
		consumerId: targetConsumerId,
		scope: resolvedScope,
		projectCwd: input.projectCwd,
		requireInstalled: !hasExactTarget,
	});
	return { targetConsumerId, resolvedScope };
}

function deriveStatus(required: readonly string[], grants: readonly GrantSummaryDto[]): PluginAccountStatus {
	if (grants.some((g) => g.status === "paused_domain_drift")) return "paused_drift";
	if (grants.some((g) => g.status === "expired")) return "expired";
	if (required.length === 0) return grants.some((g) => g.status === "active") ? "ready" : "not_required";
	const active = new Set(grants.filter((g) => g.status === "active").map((g) => g.provider));
	return required.every((p) => active.has(canonicalizeProviderId(p))) ? "ready" : "missing";
}

/** Factory for `PluginHandlerDeps["accountResolver"]` consumed by `handlers/plugins.ts`. */
export function createPluginAccountResolver(
	agentDir: string,
	deps: Pick<PluginAccountsDeps, "accountStore" | "grantService">,
): NonNullable<PluginHandlerDeps["accountResolver"]> {
	const registry = new PluginRegistryStore(agentDir);
	return {
		async resolve(pluginKey: string, cwd?: string) {
			const record = registry
				.read()
				.plugins.find((p) => p.pluginKey === pluginKey || p.installId === pluginKey);
			const canonicalKey = record?.pluginKey ?? pluginKey;
			const pack = getSciencePack(canonicalKey);
			const reqs = record?.manifest.providers ?? [];
			const providerIds = new Set<string>(reqs.map((p) => canonicalizeProviderId(p.provider)));
			if (providerIds.size === 0 && pack)
				for (const id of pack.providerIds) providerIds.add(canonicalizeProviderId(id));
			const consumerIds = new Set<string>([canonicalKey, pluginKey]);
			if (record?.installId) consumerIds.add(record.installId);
			const seenGrantIds = new Set<string>();
			const grants: GrantSummaryDto[] = [];
			for (const cid of consumerIds) {
				for (const g of deps.grantService.listGrants({ consumerId: cid, projectCwd: cwd }).grants) {
					if (seenGrantIds.has(g.grantId)) continue;
					if (providerIds.size > 0 && !providerIds.has(g.provider)) continue;
					seenGrantIds.add(g.grantId);
					grants.push(g);
				}
			}
			const accounts = (await deps.accountStore.listAccounts()).accounts.filter((a) =>
				providerIds.has(a.provider),
			);
			return {
				accountStatus: deriveStatus(
					reqs.filter((p) => p.required).map((p) => p.provider),
					grants,
				),
				accounts,
				grants,
			};
		},
	};
}
