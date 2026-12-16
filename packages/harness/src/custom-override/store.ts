import { randomUUID } from "node:crypto";
import {
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import {
	DOMAIN_IDS,
	type HarnessConfigHistoryEntry,
	type HarnessConfigSnapshot,
	type HarnessOverridePayload,
	type HarnessScope,
	type HarnessSealStatus,
	type HarnessSection,
} from "@gyoungwe/drone-contracts";
import { readTrustDecision } from "../router/live-skills.ts";
import { enforceInvariants } from "./merge.ts";
import {
	BUILTIN_HARNESS_EFFECTIVE,
	canonicalDigest,
	EVAPORATION_BOUNDS,
	validateOverridePayload,
} from "./schema.ts";

const MAX_FILE_BYTES = 2_000_000;
const MAX_HISTORY_SNAPSHOTS = 20;
const HISTORY_FILE_RE = /^\d{13}-[a-f0-9]{64}\.json$/;

function realpathNative(target: string): string {
	const fn = typeof realpathSync.native === "function" ? realpathSync.native : realpathSync;
	return fn(target);
}

function statNoSymlink(filePath: string) {
	const info = lstatSync(filePath, { throwIfNoEntry: false });
	if (info?.isSymbolicLink()) throw new Error(`Harness symlink rejected: ${filePath}`);
	return info;
}

function readSafeFile(filePath: string): string {
	const info = statNoSymlink(filePath);
	if (!info?.isFile() || info.nlink > 1 || info.size > MAX_FILE_BYTES) {
		throw new Error(`Invalid harness file: ${filePath}`);
	}
	return readFileSync(filePath, "utf8");
}

function writeAtomicVerified(filePath: string, text: string): void {
	const tmpPath = `${filePath}.${randomUUID()}.tmp`;
	try {
		writeFileSync(tmpPath, text, { flag: "wx", mode: 0o600 });
		renameSync(tmpPath, filePath);
	} catch (error) {
		rmSync(tmpPath, { force: true });
		throw error;
	}
	if (readSafeFile(filePath) !== text) {
		throw new Error(`Harness write verification mismatch: ${filePath}`);
	}
}

interface LayerPaths {
	readonly root: string;
	readonly scope: HarnessScope;
	readonly isProject: boolean;
	readonly dir: string;
	readonly file: string;
	readonly sealFile: string;
	readonly historyDir: string;
	readonly promptsDir: string;
}

interface LayerHandle {
	load(): { status: HarnessSealStatus; value: HarnessOverridePayload };
	list(): { entries: HarnessConfigHistoryEntry[]; invalidCount: number };
	write(value: HarnessOverridePayload, summary: string): void;
	snapshot(id: string): { summary: string; value: HarnessOverridePayload };
}

function buildLayerPaths(root: string, scope: HarnessScope): LayerPaths {
	const isProject = scope === "project";
	const dir = isProject ? join(root, ".pi") : join(root, "drone", "harness");
	return {
		root,
		scope,
		isProject,
		dir,
		file: join(dir, isProject ? "drone-harness.json" : "override.json"),
		sealFile: join(dir, ".seal.json"),
		historyDir: join(dir, ".history"),
		promptsDir: join(dir, "drone-prompts"),
	};
}

function verifyLayerDirs(paths: LayerPaths): void {
	if (!paths.isProject) statNoSymlink(join(paths.root, "drone"));
	statNoSymlink(paths.dir);
}

function listMarkdownPrompts(paths: LayerPaths): string[] {
	if (!paths.isProject || !statNoSymlink(paths.promptsDir)) return [];
	return readdirSync(paths.promptsDir)
		.filter((name) => name.endsWith(".md"))
		.sort();
}

function computeSealDigest(paths: LayerPaths): string {
	return canonicalDigest([
		readSafeFile(paths.file),
		listMarkdownPrompts(paths).map((name) => [name, readSafeFile(join(paths.promptsDir, name))]),
	]);
}

function loadLayer(paths: LayerPaths): { status: HarnessSealStatus; value: HarnessOverridePayload } {
	try {
		verifyLayerDirs(paths);
		const hasFile = Boolean(statNoSymlink(paths.file));
		const hasSeal = Boolean(statNoSymlink(paths.sealFile));
		const hasPrompts = listMarkdownPrompts(paths).length > 0;
		if (!hasFile && !hasSeal && !hasPrompts) return { status: "missing", value: {} };
		const rawText = readSafeFile(paths.file);
		const parsedSeal = JSON.parse(readSafeFile(paths.sealFile)) as { sha256?: unknown };
		if (parsedSeal.sha256 !== computeSealDigest(paths) || readSafeFile(paths.file) !== rawText) {
			return { status: "tampered", value: {} };
		}
		return { status: "ok", value: validateOverridePayload(JSON.parse(rawText)) };
	} catch {
		return { status: "tampered", value: {} };
	}
}

function listHistoryNames(paths: LayerPaths): string[] {
	verifyLayerDirs(paths);
	if (!statNoSymlink(paths.historyDir)) return [];
	return readdirSync(paths.historyDir)
		.filter((name) => HISTORY_FILE_RE.test(name))
		.sort()
		.reverse();
}

function readHistorySnapshot(
	paths: LayerPaths,
	id: string,
): { summary: string; value: HarnessOverridePayload } {
	if (!listHistoryNames(paths).includes(id)) throw new Error(`Unknown history snapshot: ${id}`);
	const text = readSafeFile(join(paths.historyDir, id));
	if (!id.endsWith(`${canonicalDigest(text)}.json`)) throw new Error(`Corrupted history snapshot: ${id}`);
	const parsed = JSON.parse(text) as { summary?: unknown; value?: unknown };
	if (typeof parsed.summary !== "string") throw new Error("Invalid history summary");
	return { summary: parsed.summary, value: validateOverridePayload(parsed.value) };
}

function syncProjectPromptFiles(paths: LayerPaths, value: HarnessOverridePayload): void {
	if (!paths.isProject) return;
	const existingFiles = listMarkdownPrompts(paths);
	const fragments = value.promptFragments ?? [];
	if (fragments.length > 0) mkdirSync(paths.promptsDir, { recursive: true, mode: 0o700 });
	for (const item of fragments) {
		writeAtomicVerified(join(paths.promptsDir, `${item.id}.md`), item.content);
	}
	for (const name of existingFiles) {
		if (!fragments.some((item) => `${item.id}.md` === name)) {
			rmSync(join(paths.promptsDir, name), { force: true });
		}
	}
}

function writeLayer(paths: LayerPaths, value: HarnessOverridePayload, summary: string): void {
	validateOverridePayload(value);
	if (typeof summary !== "string" || summary.length > 500) {
		throw new Error("Invalid harness history summary");
	}
	const prior = listHistoryNames(paths);
	const stamp = Math.max(Date.now(), Number(prior[0]?.slice(0, 13) ?? 0) + 1);
	const historyText = JSON.stringify({ value, summary });
	mkdirSync(paths.historyDir, { recursive: true, mode: 0o700 });
	syncProjectPromptFiles(paths, value);
	writeAtomicVerified(paths.file, JSON.stringify(value, null, 2));
	writeAtomicVerified(paths.sealFile, JSON.stringify({ sha256: computeSealDigest(paths) }, null, 2));
	if (loadLayer(paths).status !== "ok") throw new Error("Harness seal verification failed after write");
	writeAtomicVerified(join(paths.historyDir, `${stamp}-${canonicalDigest(historyText)}.json`), historyText);
	for (const stale of prior.slice(MAX_HISTORY_SNAPSHOTS - 1)) {
		rmSync(join(paths.historyDir, stale), { force: true });
	}
}

function createLayerHandle(root: string, scope: HarnessScope): LayerHandle {
	const paths = buildLayerPaths(root, scope);
	return {
		load: () => loadLayer(paths),
		list: () => {
			const entries: HarnessConfigHistoryEntry[] = [];
			let invalidCount = 0;
			for (const id of listHistoryNames(paths).slice(0, MAX_HISTORY_SNAPSHOTS)) {
				try {
					entries.push({
						id,
						scope,
						timestamp: new Date(Number(id.slice(0, 13))).toISOString(),
						summary: readHistorySnapshot(paths, id).summary,
					});
				} catch {
					invalidCount += 1;
				}
			}
			return { entries, invalidCount };
		},
		write: (value, summary) => writeLayer(paths, value, summary),
		snapshot: (id) => readHistorySnapshot(paths, id),
	};
}

function buildSnapshot(
	globalLayer: LayerHandle,
	localLayer: LayerHandle | undefined,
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
	if (sealStatus.global === "tampered") {
		validationWarnings.push("global: tampered; override skipped (fail-closed)");
	}
	if (sealStatus.project === "tampered") {
		validationWarnings.push("project: tampered; override skipped (fail-closed)");
	}
	const history: HarnessConfigHistoryEntry[] = [];
	for (const source of [globalLayer, localLayer]) {
		if (!source) continue;
		try {
			const listed = source.list();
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
	const compatCwd = (deps.realpathCompat ?? realpathSync)(cwd);
	const candidates = compatCwd === nativeCwd ? [nativeCwd] : [nativeCwd, compatCwd];
	const lookup = deps.lookupTrust ?? readTrustDecision;
	let trusted = false;
	for (const candidate of candidates) {
		const decision = lookup(agentDir, candidate);
		if (decision === false) return false;
		if (decision === true) trusted = true;
	}
	return trusted;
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
	const globalLayer = createLayerHandle(resolvedAgentDir, "global");

	const requireProjectLayer = (): LayerHandle => {
		if (!projectCwd || !isProjectTrusted()) throw new Error("PROJECT_UNTRUSTED");
		return createLayerHandle(projectCwd, "project");
	};
	const targetLayer = (scope: HarnessScope): LayerHandle => {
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
