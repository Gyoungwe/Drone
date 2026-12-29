import { isAbsolute, join, resolve } from "node:path";
import {
	createSealedJsonLayer,
	isDroneSafeMode,
	realpathNative,
	resolveCanonicalProjectTrust,
	type SealedJsonLayerHandle,
	type UiOverrideScope,
	type UiOverridesHistoryEntry,
	type UiOverridesSnapshot,
	type UiOverridesV1,
} from "@gyoungwe/drone-contracts";
import { ProjectTrustStore } from "../session-engine/engine";
import {
	DEFAULT_UI_OVERRIDES_EFFECTIVE,
	enforceUiOverridesInvariants,
	validateUiOverridesPayload,
} from "./ui-overrides-schema";

export interface UiOverridesStoreOptions {
	readonly cwd?: string;
	readonly safeMode?: boolean;
	readonly lookupTrust?: (resolvedAgentDir: string, targetCwd: string) => boolean | null;
}

export interface UiOverridesStore {
	get(): UiOverridesSnapshot;
	save(scope: UiOverrideScope, data: unknown, summary?: string): UiOverridesSnapshot;
	reset(scope: UiOverrideScope): UiOverridesSnapshot;
	rollback(scope: UiOverrideScope, snapshotId: string): UiOverridesSnapshot;
}

const emptyUiOverrides = (): UiOverridesV1 => ({ schemaVersion: 1 });

function createUiLayer(root: string, scope: UiOverrideScope): SealedJsonLayerHandle<UiOverridesV1> {
	const isProject = scope === "project";
	const dir = isProject ? join(root, ".pi") : join(root, "drone", "ui-overrides");
	return createSealedJsonLayer<UiOverridesV1>({
		paths: {
			dir,
			file: join(dir, isProject ? "drone-ui.json" : "override.json"),
			sealFile: join(dir, isProject ? ".drone-ui.seal.json" : ".seal.json"),
			historyDir: join(dir, isProject ? ".drone-ui.history" : ".history"),
			parentDirs: isProject ? [] : [join(root, "drone")],
		},
		label: "UI overrides",
		validate: (raw) => validateUiOverridesPayload(raw, scope),
		emptyValue: emptyUiOverrides,
	});
}

function defaultLookupTrust(agentDir: string, targetCwd: string): boolean | null {
	try {
		return new ProjectTrustStore(agentDir).get(targetCwd);
	} catch {
		return null;
	}
}

function collectHistory(
	globalLayer: SealedJsonLayerHandle<UiOverridesV1>,
	projectLayer: SealedJsonLayerHandle<UiOverridesV1> | undefined,
	warnings: string[],
): UiOverridesHistoryEntry[] {
	const history: UiOverridesHistoryEntry[] = [];
	for (const [scope, layer] of [
		["global", globalLayer],
		["project", projectLayer],
	] as const) {
		if (!layer) continue;
		try {
			const listed = layer.list(scope);
			history.push(...listed.entries);
			if (listed.invalidCount > 0) {
				warnings.push(`Invalid ${scope} UI overrides history entry skipped (${listed.invalidCount})`);
			}
		} catch {
			warnings.push(`Invalid ${scope} UI overrides history entry skipped`);
		}
	}
	return history;
}

function buildSnapshot(
	globalLayer: SealedJsonLayerHandle<UiOverridesV1>,
	projectLayer: SealedJsonLayerHandle<UiOverridesV1> | undefined,
	projectCwd: string | null,
	safeMode: boolean,
): UiOverridesSnapshot {
	const globalLoad = globalLayer.load();
	const projectLoad = projectLayer?.load();
	const clampWarnings: string[] = [];
	const history = collectHistory(globalLayer, projectLayer, clampWarnings);
	const globalValue = globalLoad.status === "ok" ? globalLoad.value : null;
	const projectValue = projectLoad?.status === "ok" ? projectLoad.value : null;
	const tamperReasons: string[] = [];
	if (globalLoad.status === "tampered") tamperReasons.push(`global: ${globalLoad.reason ?? "tampered"}`);
	if (projectLoad?.status === "tampered") tamperReasons.push(`project: ${projectLoad.reason ?? "tampered"}`);
	const tamperReason = tamperReasons.length > 0 ? tamperReasons.join("; ") : undefined;
	const base = {
		global: globalValue,
		project: projectValue,
		history,
		projectTrusted: Boolean(projectLayer),
		projectCwd,
	};

	if (safeMode || tamperReason) {
		return {
			...base,
			effective: DEFAULT_UI_OVERRIDES_EFFECTIVE,
			status: safeMode ? "safe_mode" : "tampered",
			...(tamperReason ? { tamperReason } : {}),
			clampWarnings,
			safeMode,
		};
	}

	const merged = enforceUiOverridesInvariants(globalValue, projectValue);
	clampWarnings.push(...merged.clampWarnings);
	return {
		...base,
		effective: merged.effective,
		status: globalValue || projectValue ? "ok" : "default",
		clampWarnings,
		safeMode: false,
	};
}

export function createUiOverridesStore(
	agentDir: string,
	options: UiOverridesStoreOptions = {},
): UiOverridesStore {
	const { cwd } = options;
	if (cwd !== undefined && (!cwd || !isAbsolute(cwd))) {
		throw new Error("Invalid cwd: must be an absolute path");
	}
	const resolvedAgentDir = (() => {
		try {
			return realpathNative(resolve(agentDir));
		} catch {
			return resolve(agentDir);
		}
	})();
	const projectCwd = cwd ? realpathNative(cwd) : null;
	const lookupTrust = options.lookupTrust ?? defaultLookupTrust;
	const isSafeMode = () => options.safeMode ?? isDroneSafeMode();
	const isProjectTrusted = () =>
		Boolean(
			cwd && projectCwd && resolveCanonicalProjectTrust(resolvedAgentDir, cwd, projectCwd, lookupTrust),
		);
	const globalLayer = createUiLayer(resolvedAgentDir, "global");
	const requireProjectLayer = (): SealedJsonLayerHandle<UiOverridesV1> => {
		if (!projectCwd || !isProjectTrusted()) throw new Error("PROJECT_UNTRUSTED");
		return createUiLayer(projectCwd, "project");
	};
	const targetLayer = (scope: UiOverrideScope): SealedJsonLayerHandle<UiOverridesV1> => {
		if (scope === "global") return globalLayer;
		if (scope === "project") return requireProjectLayer();
		throw new Error(`Invalid UI overrides scope: ${String(scope)}`);
	};

	const get = () =>
		buildSnapshot(
			globalLayer,
			isProjectTrusted() ? requireProjectLayer() : undefined,
			projectCwd,
			isSafeMode(),
		);
	const save = (scope: UiOverrideScope, data: unknown, summary = "Save UI overrides") => {
		targetLayer(scope).write(validateUiOverridesPayload(data, scope), summary);
		return get();
	};
	const reset = (scope: UiOverrideScope) => {
		targetLayer(scope).write(emptyUiOverrides(), `Reset ${scope} UI overrides`);
		return get();
	};
	const rollback = (scope: UiOverrideScope, snapshotId: string) => {
		const layer = targetLayer(scope);
		layer.write(layer.snapshot(snapshotId).value, `Rollback ${snapshotId}`);
		return get();
	};

	return { get, save, reset, rollback };
}
