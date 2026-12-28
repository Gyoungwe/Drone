import { buildBuiltinPackManifest } from "../../plugins/command-index";
import { PluginRegistryStore } from "../../plugins/registry";
import { getSciencePack } from "../../plugins/science-packs";

/** Seeds enabled built-in packs into a temporary test registry for sidecar tests. */
export function seedEnabledBuiltinPacks(agentDir: string, packIds: readonly string[]): void {
	const packs = packIds.map((id) => getSciencePack(id)).filter((p): p is NonNullable<typeof p> => Boolean(p));
	const now = new Date().toISOString();
	new PluginRegistryStore(agentDir).writeLocked({
		plugins: packs.map((pack, idx) => ({
			installId: `inst-${idx + 1}`,
			pluginKey: pack.pluginKey,
			sourceKey: pack.sourceKey,
			sourceKind: "builtin_pack" as const,
			revision: "r1",
			activeRevision: "r1",
			scope: "global" as const,
			enabled: true,
			disabledProjects: [],
			disabledSkillIds: [],
			installedAt: now,
			updatedAt: now,
			manifest: buildBuiltinPackManifest(pack),
		})),
		componentOwners: {},
	});
}
