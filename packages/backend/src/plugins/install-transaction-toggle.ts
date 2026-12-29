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
	readonly expectedDisabledProjects?: readonly string[];
	readonly clearProjectDisableCwd?: string;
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

const drift = (pluginKey: string, detail: string): never => {
	throw new NshHostError(
		"APPROVAL_BINDING_DRIFT",
		`Plugin "${pluginKey}" ${detail} changed before toggle; please re-preview.`,
	);
};

function assertExpectedBindingLocked(target: InstalledPluginRecord, input: TogglePluginInput): void {
	if (input.expectedRevision !== undefined && target.activeRevision !== input.expectedRevision) {
		drift(target.pluginKey, "revision");
	}
	if (input.expectedVersion !== undefined && target.manifest.version !== input.expectedVersion) {
		drift(target.pluginKey, "version");
	}
	if (input.expectedScope !== undefined && target.scope !== input.expectedScope) {
		drift(target.pluginKey, "scope");
	}
	if (input.expectedProjectCwd !== undefined && (target.projectCwd ?? "") !== input.expectedProjectCwd) {
		drift(target.pluginKey, "project binding");
	}
	if (input.expectedEnabled !== undefined && target.enabled !== input.expectedEnabled) {
		drift(target.pluginKey, "enabled state");
	}
	if (input.expectedDisabledProjects !== undefined) {
		const a = [...target.disabledProjects].sort();
		const b = [...input.expectedDisabledProjects].sort();
		if (a.length !== b.length || a.some((v, idx) => v !== b[idx])) {
			drift(target.pluginKey, "project disable state");
		}
	}
}

function buildNextToggledRecord(
	target: InstalledPluginRecord,
	input: TogglePluginInput,
	now: string,
): InstalledPluginRecord {
	if (input.skillId) {
		return {
			...target,
			disabledSkillIds: toggleSetItem(target.disabledSkillIds, input.skillId, !input.enabled),
			updatedAt: now,
		};
	}
	if (input.cwd) {
		const activateProject =
			input.enabled && target.scope === "project" && !target.enabled && target.projectCwd === input.cwd;
		return {
			...target,
			...(activateProject ? { enabled: true } : {}),
			disabledProjects: toggleSetItem(target.disabledProjects, input.cwd, !input.enabled),
			updatedAt: now,
		};
	}
	const clearCwd = input.enabled ? input.clearProjectDisableCwd : undefined;
	return {
		...target,
		enabled: input.enabled,
		...(clearCwd ? { disabledProjects: toggleSetItem(target.disabledProjects, clearCwd, false) } : {}),
		updatedAt: now,
	};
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
		const updated = buildNextToggledRecord(target, input, new Date().toISOString());
		const checkCwd = input.cwd ?? input.clearProjectDisableCwd;
		const availability = computePluginAvailability(updated, { cwd: checkCwd });
		if (input.enabled && checkCwd && !input.skillId && !availability.enabledInProject) {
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
