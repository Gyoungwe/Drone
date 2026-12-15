import { lstat, realpath, stat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { type DecisionPointsConfig, type LocalLayaStatusView, SAFE_DECISION_MODEL_RE } from "@drone/shared";
import { fastbrainConfig } from "../../extensions/fastbrain";
import { privateState } from "../state";
import {
	type FastBrainPatchInput,
	type FastBrainStatus,
	type NshHostContext,
	NshHostError,
	type RpcHandler,
} from "../types";
import { pick } from "./conversation-files";
import { assertNoSymlinkAncestors, assertNotProtectedDir, sanitizeSecretText } from "./settings-guards";
import {
	buildDecisionPoints,
	clearFastBrainCorpus,
	decisionCorpusDir,
	exportFastBrainCorpus,
	readLocalDecisionModel,
	scanLocalCorpusStats,
	validatePointsPatch,
	writeLocalDecisionModel,
} from "./task-assistance-corpus";
import {
	createLocalLayaUpdateHandlers,
	enrichLocalLayaStatus,
	hotSwapLocalLayaDir,
} from "./task-assistance-update";
import { publicPath } from "./workspace";

const NOT_INSTALLED_LAYA: LocalLayaStatusView = {
	installed: false,
	runtimeReady: false,
	platformSupported:
		process.platform === "darwin" || process.platform === "linux" || process.platform === "win32",
	modelId: null,
	modelSource: null,
	modelDir: null,
	diskBytes: 0,
	state: "not-installed",
};

interface CachedFastBrainMeta {
	selectedModel?: string;
	availableModels?: string[];
	latencyMs?: number;
}
type FastBrainMetaStore = ReturnType<typeof privateState<CachedFastBrainMeta>>;

async function validateModelDir(ctx: NshHostContext, rawDir: string): Promise<string> {
	const trimmed = rawDir.trim();
	if (!trimmed || trimmed.includes("\0") || !isAbsolute(trimmed)) {
		throw new NshHostError("INVALID_PATH", "Absolute local model directory required");
	}
	const linkInfo = await lstat(trimmed).catch(() => null);
	if (!linkInfo) throw new NshHostError("INVALID_PATH", "Model directory does not exist");
	if (linkInfo.isSymbolicLink()) {
		throw new NshHostError("INVALID_PATH", "Symlink model directory is not allowed");
	}
	await assertNoSymlinkAncestors(trimmed);
	const canonical = await realpath(trimmed);
	const info = await stat(canonical);
	if (!info.isDirectory()) throw new NshHostError("INVALID_PATH", "Model path must be a directory");
	assertNotProtectedDir(canonical);
	await publicPath(ctx, canonical, true);
	return canonical;
}

async function readFastBrainStatus(
	ctx: NshHostContext,
	metaStore: FastBrainMetaStore,
	lastLatencyMs: number | undefined,
	config = fastbrainConfig(ctx.agentDir, ctx.extensionRoots),
): Promise<FastBrainStatus> {
	const { decisionModel: dm, localLaya: laya } = ctx.backend;
	if (!config && !dm && !laya) return { installed: false, mode: null, keySet: false };
	let mode: "local" | "jev" | null = null;
	let keySet = false;
	let model: string | undefined;
	let availableModels: string[] | undefined;
	let localLaya: LocalLayaStatusView | undefined;
	let pointsCfg: Partial<DecisionPointsConfig> | undefined;
	let corpusCaptureEnabled: boolean | undefined;
	if (config) ({ mode, keySet } = await config.read());
	if (dm) {
		const view = await dm.getSettings();
		if (!config) {
			mode = !view.enabled ? null : view.engine === "laya-local" ? "local" : "jev";
			keySet = view.apiKeySet;
		}
		model = view.selectedModel ?? view.resolvedModel;
		if (view.availableModels?.length) availableModels = [...view.availableModels];
		if (view.localLaya) localLaya = view.localLaya;
		pointsCfg = view.points;
		corpusCaptureEnabled = view.corpusCaptureEnabled;
	} else {
		const localFile = await readLocalDecisionModel(ctx.agentDir);
		pointsCfg = localFile.points;
		corpusCaptureEnabled = localFile.corpusCaptureEnabled;
	}
	if (laya && !localLaya) localLaya = await laya.getStatus();
	if (localLaya) localLaya = await enrichLocalLayaStatus(localLaya);
	const saved = await metaStore.read().catch(() => ({}) as CachedFastBrainMeta);
	const resolvedModel = model ?? saved.selectedModel;
	const resolvedModels =
		availableModels ?? (saved.availableModels?.length ? [...saved.availableModels] : undefined);
	const latencyMs = lastLatencyMs ?? saved.latencyMs;
	const corpusDir = decisionCorpusDir(ctx.agentDir);
	const corpusStats = dm?.getCorpusStats ? await dm.getCorpusStats() : await scanLocalCorpusStats(corpusDir);
	return {
		installed: true,
		mode,
		keySet,
		...(resolvedModel ? { model: resolvedModel } : {}),
		...(resolvedModels ? { availableModels: resolvedModels } : {}),
		...(latencyMs !== undefined ? { latencyMs } : {}),
		...(localLaya ? { localLaya } : {}),
		points: buildDecisionPoints(pointsCfg),
		corpusCaptureEnabled: corpusCaptureEnabled ?? false,
		corpusDir,
		corpusStats,
	};
}

function createLayaHandlers(ctx: NshHostContext, chooseDir: typeof pick): Record<string, RpcHandler> {
	const requireLaya = () => {
		if (!ctx.backend.localLaya) {
			throw new NshHostError("SERVICE_UNAVAILABLE", "Local Laya service is unavailable");
		}
		return ctx.backend.localLaya;
	};
	return {
		"settings.getLocalLayaStatus": async () =>
			ctx.backend.localLaya
				? enrichLocalLayaStatus(await ctx.backend.localLaya.getStatus())
				: { ...NOT_INSTALLED_LAYA },
		"settings.installLocalLaya": async () => {
			const laya = requireLaya();
			const unsub = laya.onProgress((status) => ctx.emitEvent({ type: "local_laya_progress", status }));
			try {
				return await enrichLocalLayaStatus(await laya.install());
			} finally {
				unsub();
			}
		},
		"settings.cancelLocalLayaInstall": async () => {
			const laya = requireLaya();
			await laya.cancel();
			return enrichLocalLayaStatus(await laya.getStatus());
		},
		"settings.uninstallLocalLaya": () => requireLaya().uninstall(),
		"settings.importLocalLayaDir": async (rawDir?: unknown) => {
			requireLaya();
			let targetDir: string;
			if (rawDir === undefined || rawDir === null || rawDir === "") {
				const picked = await chooseDir(true, ctx.defaultCwd, false);
				if (!picked) throw new NshHostError("CANCELLED", "Model folder selection cancelled");
				targetDir = picked;
			} else if (typeof rawDir === "string") {
				targetDir = rawDir;
			} else {
				throw new NshHostError("INVALID_ARGS", "Expected directory path string");
			}
			return hotSwapLocalLayaDir(ctx, await validateModelDir(ctx, targetDir));
		},
		...createLocalLayaUpdateHandlers(ctx),
	};
}

function requireReadyConfig(ctx: NshHostContext) {
	const config = fastbrainConfig(ctx.agentDir, ctx.extensionRoots);
	if (!config && !ctx.backend.decisionModel) {
		throw new NshHostError("NOT_INSTALLED", "Task assistance is unavailable");
	}
	return config;
}

async function applyFastBrainMode(ctx: NshHostContext, mode: unknown) {
	if (mode !== null && mode !== "local" && mode !== "jev") {
		throw new NshHostError("INVALID_ARGS", "Invalid task assistance mode");
	}
	const config = requireReadyConfig(ctx);
	if (config) await config.setMode(mode);
	if (ctx.backend.decisionModel) {
		const cur = await ctx.backend.decisionModel.getSettings();
		await ctx.backend.decisionModel.saveSettings({
			enabled: mode !== null,
			engine: mode === "local" ? "laya-local" : mode === "jev" ? "typesafe-cloud" : cur.engine,
			points: cur.points,
			corpusCaptureEnabled: cur.corpusCaptureEnabled,
			...(cur.selectedModel ? { selectedModel: cur.selectedModel } : {}),
			...(cur.localModelDir !== undefined ? { localModelDir: cur.localModelDir } : {}),
		});
	}
	return config;
}

async function applyFastBrainKey(ctx: NshHostContext, key: unknown) {
	if (key !== null && (typeof key !== "string" || !key.trim())) {
		throw new NshHostError("INVALID_ARGS", "Invalid credential");
	}
	const config = requireReadyConfig(ctx);
	try {
		if (config) await config.setKey(key);
		if (ctx.backend.decisionModel) {
			if (key === null) await ctx.backend.decisionModel.clearApiKey();
			else await ctx.backend.decisionModel.setApiKey(key.trim());
		}
		return config;
	} catch (error) {
		if (error instanceof NshHostError) throw error;
		throw new NshHostError("WRITE_FAILED", "Could not update credential");
	}
}

async function applyFastBrainModel(ctx: NshHostContext, metaStore: FastBrainMetaStore, rawModel: unknown) {
	if (typeof rawModel !== "string" || !SAFE_DECISION_MODEL_RE.test(rawModel.trim())) {
		throw new NshHostError("INVALID_ARGS", "Invalid decision model identifier");
	}
	const model = rawModel.trim();
	const config = requireReadyConfig(ctx);
	if (ctx.backend.decisionModel) {
		const cur = await ctx.backend.decisionModel.getSettings();
		await ctx.backend.decisionModel.saveSettings({
			enabled: cur.enabled,
			...(cur.engine ? { engine: cur.engine } : {}),
			points: cur.points,
			corpusCaptureEnabled: cur.corpusCaptureEnabled,
			...(cur.localModelDir !== undefined ? { localModelDir: cur.localModelDir } : {}),
			selectedModel: model,
		});
	}
	await metaStore.update((old) => ({ ...old, selectedModel: model }));
	return config;
}

async function applyFastBrainPatch(ctx: NshHostContext, metaStore: FastBrainMetaStore, rawPatch: unknown) {
	if (!rawPatch || typeof rawPatch !== "object" || Array.isArray(rawPatch)) {
		throw new NshHostError("INVALID_ARGS", "Expected FastBrain patch object");
	}
	const patch = rawPatch as FastBrainPatchInput;
	const pointsPatch = patch.points !== undefined ? validatePointsPatch(patch.points) : undefined;
	if (patch.corpusCaptureEnabled !== undefined && typeof patch.corpusCaptureEnabled !== "boolean") {
		throw new NshHostError("INVALID_ARGS", "Expected boolean corpusCaptureEnabled");
	}
	let config = requireReadyConfig(ctx);
	if (patch.mode !== undefined) config = await applyFastBrainMode(ctx, patch.mode);
	if (patch.model !== undefined) config = await applyFastBrainModel(ctx, metaStore, patch.model);
	if (pointsPatch !== undefined || patch.corpusCaptureEnabled !== undefined) {
		if (ctx.backend.decisionModel) {
			const cur = await ctx.backend.decisionModel.getSettings();
			await ctx.backend.decisionModel.saveSettings({
				enabled: cur.enabled,
				...(cur.engine ? { engine: cur.engine } : {}),
				points: { ...cur.points, ...(pointsPatch ?? {}) },
				corpusCaptureEnabled: patch.corpusCaptureEnabled ?? cur.corpusCaptureEnabled,
				...(cur.selectedModel ? { selectedModel: cur.selectedModel } : {}),
				...(cur.localModelDir !== undefined ? { localModelDir: cur.localModelDir } : {}),
			});
		} else {
			await writeLocalDecisionModel(ctx.agentDir, {
				...(pointsPatch ? { points: pointsPatch } : {}),
				...(patch.corpusCaptureEnabled !== undefined
					? { corpusCaptureEnabled: patch.corpusCaptureEnabled }
					: {}),
			});
		}
	}
	return config;
}

export function taskAssistance(ctx: NshHostContext, chooseDir = pick) {
	const metaStore = privateState<CachedFastBrainMeta>(ctx, "fastbrain-meta", () => ({}));
	let lastLatencyMs: number | undefined;
	const read = (config = fastbrainConfig(ctx.agentDir, ctx.extensionRoots)) =>
		readFastBrainStatus(ctx, metaStore, lastLatencyMs, config);
	const setMode = async (mode: unknown) => read(await applyFastBrainMode(ctx, mode));
	const setKey = async (key: unknown) => read(await applyFastBrainKey(ctx, key));
	const setModel = async (rawModel: unknown) => read(await applyFastBrainModel(ctx, metaStore, rawModel));
	const setFastBrain = async (patch: unknown) => read(await applyFastBrainPatch(ctx, metaStore, patch));
	const testFastBrain = async () => {
		const dm = ctx.backend.decisionModel;
		if (!dm) {
			const msg = "Decision model service unavailable";
			return { ok: false, latencyMs: 0, message: msg, detail: msg };
		}
		const res = await dm.testConnection();
		lastLatencyMs = res.latencyMs;
		await metaStore
			.update((old) => ({
				...old,
				latencyMs: res.latencyMs,
				...(res.availableModels?.length ? { availableModels: [...res.availableModels] } : {}),
			}))
			.catch(() => undefined);
		const message = res.ok ? (res.model ?? "OK") : sanitizeSecretText(res.reason, "Connection probe failed");
		return {
			ok: res.ok,
			latencyMs: res.latencyMs,
			message,
			detail: message,
			...(res.model ? { model: res.model } : {}),
		};
	};
	const handlers: Record<string, RpcHandler> = {
		"settings.getFastBrain": () => read(),
		"settings.setFastBrain": setFastBrain,
		"settings.setFastBrainMode": setMode,
		"settings.setFastBrainKey": setKey,
		"settings.setFastBrainModel": setModel,
		"settings.testFastBrain": testFastBrain,
		"settings.exportFastBrainCorpus": (input?: unknown) => exportFastBrainCorpus(ctx, input),
		"settings.clearFastBrainCorpus": () => clearFastBrainCorpus(ctx),
		...createLayaHandlers(ctx, chooseDir),
	};
	return { read: () => read(), setMode, setKey, setModel, setFastBrain, testFastBrain, handlers };
}
