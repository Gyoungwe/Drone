import type { PluginScope } from "@gyoungwe/drone-contracts/nsh-protocol";
import { NshHostError } from "../nsh-host/types";
import { computePluginAvailability, type InstalledPluginRecord, type PluginRegistryStore } from "./registry";
import { resolveSkillsProjectionRoot, syncToggledSkillProjections } from "./science-fetch";

export interface TogglePluginInput {
	readonly installId: string;
	readonly enabled: boolean;
	readonly cwd?: string;
	readonly skillId?: string;
	readonly expectedRevision?: string;
	readonly expectedVersion?: string;
	readonly expectedScope?: PluginScope;
	readonly expectedProjectCwd?: string;
	readonly expectedEnabled?: boolean;
}

export interface TogglePluginOutcome {
	readonly enabled: boolean;
	readonly enabledInProject: boolean;
	readonly scope: PluginScope;
	readonly projectCwd?: string;
	readonly registryRevision: number;
}

const toggleSetItem = (list: readonly string[], item: string, include: boolean): string[] => {
	const set = new Set(list);
	if (include) set.add(item);
	else set.delete(item);
	return [...set].sort();
};

function assertExpectedBindingLocked(target: InstalledPluginRecord, input: TogglePluginInput): void {
	if (input.expectedRevision !== undefined && target.activeRevision !== input.expectedRevision) {
		throw new NshHostError(
			"APPROVAL_BINDING_DRIFT",
			`Plugin "${target.pluginKey}" revision changed before toggle; please re-preview.`,
		);
	}
	if (input.expectedVersion !== undefined && target.manifest.version !== input.expectedVersion) {
		throw new NshHostError(
			"APPROVAL_BINDING_DRIFT",
			`Plugin "${target.pluginKey}" version changed before toggle; please re-preview.`,
		);
	}
	if (input.expectedScope !== undefined && target.scope !== input.expectedScope) {
		throw new NshHostError(
			"APPROVAL_BINDING_DRIFT",
			`Plugin "${target.pluginKey}" scope changed before toggle; please re-preview.`,
		);
	}
	if (input.expectedProjectCwd !== undefined && (target.projectCwd ?? "") !== input.expectedProjectCwd) {
		throw new NshHostError(
			"APPROVAL_BINDING_DRIFT",
			`Plugin "${target.pluginKey}" project binding changed before toggle; please re-preview.`,
		);
	}
	if (input.expectedEnabled !== undefined && target.enabled !== input.expectedEnabled) {
		throw new NshHostError(
			"APPROVAL_BINDING_DRIFT",
			`Plugin "${target.pluginKey}" enabled state changed before toggle; please re-preview.`,
		);
	}
}

/** Executes plugin toggle atomically inside the registry lock with binding verification and real availability readback. */
export async function executeTogglePluginLocked(
	agentDir: string,
	store: PluginRegistryStore,
	input: TogglePluginInput,
): Promise<TogglePluginOutcome> {
	return store.withLock(async () => {
		const current = store.read();
		const target = current.plugins.find((p) => p.installId === input.installId);
		if (!target) throw new NshHostError("NOT_FOUND", `Installed plugin not found: ${input.installId}`);
		assertExpectedBindingLocked(target, input);

		const now = new Date().toISOString();
		const updated: InstalledPluginRecord = input.skillId
			? {
					...target,
					disabledSkillIds: toggleSetItem(target.disabledSkillIds, input.skillId, !input.enabled),
					updatedAt: now,
				}
			: input.cwd
				? {
						...target,
						...(input.enabled &&
						target.scope === "project" &&
						!target.enabled &&
						target.projectCwd === input.cwd
							? { enabled: true }
							: {}),
						disabledProjects: toggleSetItem(target.disabledProjects, input.cwd, !input.enabled),
						updatedAt: now,
					}
				: { ...target, enabled: input.enabled, updatedAt: now };

		const availability = computePluginAvailability(updated, { cwd: input.cwd });
		if (input.enabled && input.cwd && !input.skillId && !availability.enabledInProject) {
			throw new NshHostError(
				"APPROVAL_BINDING_DRIFT",
				`Plugin "${target.pluginKey}" is globally disabled and cannot become active in this project without enabling globally; please re-preview.`,
			);
		}

		const nextPlugins = current.plugins.map((p) => (p.installId === input.installId ? updated : p));
		const committed = store.writeLocked(
			{ plugins: nextPlugins, componentOwners: current.componentOwners },
			current.revision,
		);
		const affected = input.skillId
			? [input.skillId]
			: !input.cwd || updated.enabled !== target.enabled
				? target.manifest.skills.map((s) => s.id)
				: [];
		if (affected.length > 0) {
			const projectionRoot = resolveSkillsProjectionRoot(agentDir, target.scope, target.projectCwd);
			const scopedPlugins = nextPlugins.filter(
				(p) => resolveSkillsProjectionRoot(agentDir, p.scope, p.projectCwd) === projectionRoot,
			);
			await syncToggledSkillProjections({
				projectionRoot,
				pluginsRootDir: store.rootDir,
				componentOwners: current.componentOwners,
				allPlugins: scopedPlugins,
				affectedSkillIds: affected,
			});
		}
		return {
			enabled: input.enabled,
			enabledInProject: availability.enabledInProject,
			scope: updated.scope,
			...(updated.projectCwd ? { projectCwd: updated.projectCwd } : {}),
			registryRevision: committed.revision,
		};
	});
}
