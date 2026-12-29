import { mkdirSync, readdirSync, rmSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import {
	DOMAIN_IDS,
	type HarnessConfigHistoryEntry,
	type HarnessConfigSnapshot,
	type HarnessOverridePayload,
	type HarnessScope,
	type HarnessSection,
} from "@gyoungwe/drone-contracts";
import { readTrustDecision } from "../router/live-skills.ts";
import { enforceInvariants } from "./merge.ts";
import { BUILTIN_HARNESS_EFFECTIVE, EVAPORATION_BOUNDS, validateOverridePayload } from "./schema.ts";
import {
	createSealedJsonLayer,
	readSafeFile,
	realpathNative,
	resolveCanonicalProjectTrust,
	type SealedJsonLayerHandle,
	statNoSymlink,
	writeAtomicVerified,
} from "./sealed-json-store.ts";

interface LayerPaths {
	readonly isProject: boolean;
	readonly dir: string;
	readonly file: string;
	readonly sealFile: string;
	readonly historyDir: string;
	readonly promptsDir: string;
	readonly parentDirs: readonly string[];
}

function buildLayerPaths(root: string, scope: HarnessScope): LayerPaths {
	const isProject = scope === "project";
	const dir = isProject ? join(root, ".pi") : join(root, "drone", "harness");
	return {
		isProject,
		dir,
		file: join(dir, isProject ? "drone-harness.json" : "override.json"),
		sealFile: join(dir, ".seal.json"),
		historyDir: join(dir, ".history"),
		promptsDir: join(dir, "drone-prompts"),
		parentDirs: isProject ? [] : [join(root, "drone")],
	};
}

function listMarkdownPrompts(paths: LayerPaths): string[] {
	if (!paths.isProject || !statNoSymlink(paths.promptsDir, "Harness")) return [];
	return readdirSync(paths.promptsDir)
		.filter((name) => name.endsWith(".md"))
		.sort();
}

function syncProjectPromptFiles(paths: LayerPaths, value: HarnessOverridePayload): void {
	if (!paths.isProject) return;
	const existingFiles = listMarkdownPrompts(paths);
	const fragments = value.promptFragments ?? [];
	if (fragments.length > 0) mkdirSync(paths.promptsDir, { recursive: true, mode: 0o700 });
	for (const item of fragments) {
		writeAtomicVerified(join(paths.promptsDir, `${item.id}.md`), item.content, undefined, "Harness");
	}
	for (const name of existingFiles) {
		if (!fragments.some((item) => `${item.id}.md` === name)) {
			rmSync(join(paths.promptsDir, name), { force: true });
		}
	}
}

function createHarnessLayer(
	root: string,
	scope: HarnessScope,
): SealedJsonLayerHandle<HarnessOverridePayload> {
	const paths = buildLayerPaths(root, scope);
	return createSealedJsonLayer<HarnessOverridePayload>({
		paths,
		label: "Harness",
		validate: validateOverridePayload,
		emptyValue: () => ({}),
		extraDigestParts: () =>
			listMarkdownPrompts(paths).map((name) => [
				name,
				readSafeFile(join(paths.promptsDir, name), undefined, "Harness"),
			]),
		hasExtraArtifacts: () => listMarkdownPrompts(paths).length > 0,
		beforeWrite: (value) => syncProjectPromptFiles(paths, value),
	});
}

function buildSnapshot(
	globalLayer: SealedJsonLayerHandle<HarnessOverridePayload>,
	localLayer: SealedJsonLayerHandle<HarnessOverridePayload> | undefined,
	projectCwd: string | null,
): HarnessConfigSnapshot {
	const upper = localLayer?.load();
	const lower = globalLayer.load();
	const projectOverride = upper?.value ?? {};
	const globalOverride = lower.value;
	const sealStatus: HarnessConfigSnapshot["sealStatus"] = {
		global: lower.status,
		project: upper?.status ?? "skipped",
	};
	const validationWarnings: string[] = [];
	if (sealStatus.global === "tampered")
		validationWarnings.push("global: tampered; override skipped (fail-closed)");
	if (sealStatus.project === "tampered")
		validationWarnings.push("project: tampered; override skipped (fail-closed)");
	const history: HarnessConfigHistoryEntry[] = [];
	for (const [scope, source] of [
		["global", globalLayer],
		["project", localLayer],
	] as const) {
		if (!source) continue;
		try {
			const listed = source.list(scope);
			history.push(...listed.entries);
			if (listed.invalidCount > 0) {
				validationWarnings.push(`Invalid harness history entry skipped (${listed.invalidCount})`);
			}
		} catch {
			validationWarnings.push("Invalid harness history entry skipped");
		}
	}
	const merged = enforceInvariants(globalOverride, projectOverride);
	validationWarnings.push(...merged.clampWarnings);
	return {
		effectiveHash: merged.effectiveHash,
		builtin: BUILTIN_HARNESS_EFFECTIVE,
		globalOverride,
		projectOverride,
		effective: merged.effective,
		provenance: merged.provenance,
		diffs: merged.diffs,
		projectTrusted: Boolean(localLayer),
		projectCwd,
		sealStatus,
		validationWarnings,
		builtinDomainIds: [...DOMAIN_IDS],
		evaporationBounds: EVAPORATION_BOUNDS,
		history,
	};
}

export interface HarnessConfigStore {
	get(): HarnessConfigSnapshot;
	save(scope: HarnessScope, value: HarnessOverridePayload, summary?: string): HarnessConfigSnapshot;
	reset(scope: HarnessScope | "all", section?: HarnessSection | "all"): HarnessConfigSnapshot;
	rollback(scope: HarnessScope, historyId: string): HarnessConfigSnapshot;
}

export function resolveProjectTrust(
	agentDir: string,
	cwd: string,
	nativeCwd: string,
	deps: {
		realpathCompat?: (target: string) => string;
		lookupTrust?: (resolvedAgentDir: string, targetCwd: string) => boolean | null;
	} = {},
): boolean {
	return resolveCanonicalProjectTrust(
		agentDir,
		cwd,
		nativeCwd,
		deps.lookupTrust ?? readTrustDecision,
		deps.realpathCompat,
	);
}

export function configStore(agentDir: string, cwd?: string): HarnessConfigStore {
	if (cwd !== undefined && (!cwd || !isAbsolute(cwd))) {
		throw new Error("Invalid projectCwd: must be an absolute path");
	}
	const resolvedAgentDir = (() => {
		try {
			return realpathNative(resolve(agentDir));
		} catch {
			return resolve(agentDir);
		}
	})();
	const projectCwd = cwd ? realpathNative(cwd) : null;
	const isProjectTrusted = () =>
		Boolean(cwd && projectCwd && resolveProjectTrust(resolvedAgentDir, cwd, projectCwd));
	const globalLayer = createHarnessLayer(resolvedAgentDir, "global");
	const requireProjectLayer = (): SealedJsonLayerHandle<HarnessOverridePayload> => {
		if (!projectCwd || !isProjectTrusted()) throw new Error("PROJECT_UNTRUSTED");
		return createHarnessLayer(projectCwd, "project");
	};
	const targetLayer = (scope: HarnessScope): SealedJsonLayerHandle<HarnessOverridePayload> => {
		if (scope === "global") return globalLayer;
		if (scope === "project") return requireProjectLayer();
		throw new Error(`Invalid harness scope: ${String(scope)}`);
	};

	const get = () =>
		buildSnapshot(globalLayer, isProjectTrusted() ? requireProjectLayer() : undefined, projectCwd);
	const save = (scope: HarnessScope, value: HarnessOverridePayload, summary = "Save harness override") => {
		targetLayer(scope).write(value, summary);
		return get();
	};
	const reset = (scope: HarnessScope | "all", section: HarnessSection | "all" = "all") => {
		if (section !== "all" && !Object.hasOwn(BUILTIN_HARNESS_EFFECTIVE, section)) {
			throw new Error(`Invalid harness section: ${String(section)}`);
		}
		const layers =
			scope === "all"
				? [...(isProjectTrusted() ? [requireProjectLayer()] : []), globalLayer]
				: [targetLayer(scope)];
		for (const source of layers) {
			const next: HarnessOverridePayload = section === "all" ? {} : { ...source.load().value };
			if (section !== "all") delete next[section];
			source.write(next, `Reset ${section}`);
		}
		return get();
	};
	const rollback = (scope: HarnessScope, historyId: string) =>
		save(scope, targetLayer(scope).snapshot(historyId).value, `Rollback ${historyId}`);

	return { get, save, reset, rollback };
}
