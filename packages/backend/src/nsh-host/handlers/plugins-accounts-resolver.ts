import type { GrantSummaryDto, PluginAccountStatus } from "@gyoungwe/drone-contracts/nsh-protocol";
import { canonicalizeProviderId } from "../../plugins/provider-registry";
import { PluginRegistryStore } from "../../plugins/registry";
import { getSciencePack } from "../../plugins/science-packs";
import type { PluginHandlerDeps } from "./plugins";
import type { PluginAccountsDeps } from "./plugins-accounts";

export function resolveDefaultGrantScope(
	agentDir: string,
	consumerId: string | undefined,
	explicit: "global" | "project" | undefined,
	projectCwd: string | undefined,
): "global" | "project" {
	if (explicit === "global" || explicit === "project") return explicit;
	if (consumerId) {
		const rec = new PluginRegistryStore(agentDir)
			.read()
			.plugins.find((p) => p.pluginKey === consumerId || p.installId === consumerId);
		if (rec) return rec.scope;
		if (getSciencePack(consumerId)) return "global";
	}
	return projectCwd ? "project" : "global";
}

export function normalizeConsumerId(agentDir: string, rawConsumerId: string | undefined): string | undefined {
	const trimmed = rawConsumerId?.trim();
	if (!trimmed) return undefined;
	const rec = new PluginRegistryStore(agentDir)
		.read()
		.plugins.find((p) => p.installId === trimmed || p.pluginKey === trimmed);
	return rec ? rec.pluginKey : trimmed;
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
