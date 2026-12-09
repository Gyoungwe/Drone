import { join } from "node:path";
import {
	type DecisionModelConnectionResult,
	type DecisionModelSettings,
	type LocalLayaStatusView,
	SAFE_DECISION_MODEL_RE,
} from "@drone/shared";
import { createLogger } from "../log";
import { droneDir } from "../storage/drone-dir";
import type { DecisionEndpoint } from "./client";
import { LocalLayaBridge, type LocalLayaBridgeConfig, type LocalLayaEndpoint } from "./local-laya-bridge";
import {
	createLocalLayaInstaller,
	type LocalLayaInstallerOptions,
	type LocalLayaInstallerPort,
} from "./local-laya-installer";
import { LOCAL_LAYA_MODEL_ID, type LocalLayaManifest } from "./local-laya-manifest";
import {
	createDecisionStore,
	type DecisionStore,
	JEV_DECISION_TIMEOUT_MS,
	JEV_MODEL_ALIAS,
	LOCAL_LAYA_COLD_START_TIMEOUT_MS,
	LOCAL_LAYA_WARM_TIMEOUT_MS,
	type StoredDecisionSettings,
} from "./store";

/** Pi ModelRegistry provider id for the built-in loopback Local Laya ONNX engine. */
export const LOCAL_LAYA_PROVIDER = "laya-local";
const log = createLogger("decisions");

const LOCAL_NOT_INSTALLED_MSG =
	"本地 Laya 决策模型尚未安装或运行时未就绪，请先点击「一键安装」或导入本地模型目录。";

export interface LocalLayaConnectionResult extends DecisionModelConnectionResult {
	/** Human-readable Chinese hint when local model is missing or warmup fails (stripped before strict IPC). */
	readonly message?: string;
}

export interface LocalLayaRuntimeOptions {
	readonly agentDir: () => string;
	readonly rootDir?: string;
	readonly store?: DecisionStore;
	readonly fetch?: typeof fetch;
	readonly statfs?: LocalLayaInstallerOptions["statfs"];
	readonly platform?: NodeJS.Platform;
	readonly arch?: string;
	readonly manifest?: LocalLayaManifest;
	readonly minFreeBytes?: number;
	readonly validateUrl?: LocalLayaInstallerOptions["validateUrl"];
	readonly bridgeOverrides?: Partial<LocalLayaBridgeConfig>;
}

/** Unified Local Laya runtime combining L1 installer and L2 loopback worker bridge. */
export interface LocalLayaRuntime extends LocalLayaInstallerPort {
	cancelInstall(): Promise<void>;
	importLocalModel(dirPath: string): Promise<LocalLayaStatusView>;
	resolveActiveEndpoint(): Promise<LocalLayaEndpoint | null>;
	testConnection(enabled?: boolean): Promise<LocalLayaConnectionResult>;
	warmupIfInstalled(): Promise<boolean>;
	getWorkerPid(): number | null;
	dispose(): Promise<void>;
}

/** Strips non-contract fields so results strictly satisfy DecisionModelContract's TypeBox schema. */
export function sanitizeLocalConnectionResult(
	result: LocalLayaConnectionResult,
): DecisionModelConnectionResult {
	const safeModels = result.availableModels?.filter((id) => SAFE_DECISION_MODEL_RE.test(id));
	return {
		ok: result.ok,
		enabled: result.enabled,
		latencyMs: Math.max(0, Math.round(result.latencyMs)),
		...(result.model ? { model: result.model } : {}),
		...(safeModels && safeModels.length > 0 ? { availableModels: safeModels } : {}),
		...(result.reason ? { reason: result.reason } : {}),
	};
}

/** Connection test for the `laya-local` engine; strictly contract-shaped for IPC. */
export async function testLocalDecisionEngine(
	localLaya: LocalLayaRuntime | undefined,
	enabled: boolean,
): Promise<DecisionModelConnectionResult> {
	if (!localLaya) return { ok: false, enabled, latencyMs: 0, reason: "disabled" };
	return sanitizeLocalConnectionResult(await localLaya.testConnection(enabled));
}

export interface ResolvedDecisionTarget {
	readonly endpoint: DecisionEndpoint;
	readonly activeModel: string;
	readonly isLocal: boolean;
}

/** Builds the public DecisionModelSettings view with optional Local Laya status merged in. */
export async function buildDecisionSettingsView(
	store: DecisionStore,
	baseUrl: string,
	localLaya?: LocalLayaRuntime,
): Promise<DecisionModelSettings> {
	const settings = await store.readSettings();
	const localStatus = localLaya ? await localLaya.getStatus() : undefined;
	return {
		enabled: settings.enabled,
		engine: settings.engine ?? "typesafe-cloud",
		localModelDir: settings.localModelDir ?? null,
		...(localStatus ? { localLaya: localStatus } : {}),
		points: settings.points,
		apiKeySet: (await store.readKey(baseUrl)) !== undefined,
		corpusCaptureEnabled: settings.corpusCaptureEnabled,
		...(settings.resolvedModel ? { resolvedModel: settings.resolvedModel } : {}),
		...(settings.selectedModel ? { selectedModel: settings.selectedModel } : {}),
		...(settings.availableModels?.length ? { availableModels: [...settings.availableModels] } : {}),
	};
}

/** Resolves either the Local Laya loopback endpoint (no API key) or the TypeSafe cloud endpoint. */
export async function resolveDecisionTarget(params: {
	readonly settings: StoredDecisionSettings;
	readonly store: DecisionStore;
	readonly baseUrl: string;
	readonly timeoutMs?: number;
	readonly fetch?: typeof fetch;
	readonly localLaya?: LocalLayaRuntime;
}): Promise<ResolvedDecisionTarget | null> {
	const timeoutMs = params.timeoutMs ?? JEV_DECISION_TIMEOUT_MS;
	if (params.settings.engine === "laya-local") {
		const ep = await params.localLaya?.resolveActiveEndpoint();
		if (!ep) return null;
		const isWarm = params.localLaya?.getWorkerPid() !== null;
		const localTimeoutMs =
			params.timeoutMs ?? (isWarm ? LOCAL_LAYA_WARM_TIMEOUT_MS : LOCAL_LAYA_COLD_START_TIMEOUT_MS);
		return {
			endpoint: {
				baseUrl: ep.baseUrl,
				model: ep.modelId,
				apiKey: ep.apiKey,
				timeoutMs: localTimeoutMs,
				fetch: params.fetch,
			},
			activeModel: ep.modelId,
			isLocal: true,
		};
	}
	const apiKey = await params.store.readKey(params.baseUrl);
	if (!apiKey) return null;
	const activeModel = params.settings.selectedModel ?? JEV_MODEL_ALIAS;
	return {
		endpoint: {
			baseUrl: params.baseUrl,
			model: activeModel,
			apiKey,
			timeoutMs,
			fetch: params.fetch,
		},
		activeModel,
		isLocal: false,
	};
}

function buildBridgePatch(
	status: LocalLayaStatusView,
	runtimeDir: string,
	overrides?: Partial<LocalLayaBridgeConfig>,
): Partial<LocalLayaBridgeConfig> {
	return {
		...overrides,
		modelDir: status.modelDir ?? "",
		runtimeDir,
		modelId: status.modelId ?? overrides?.modelId ?? LOCAL_LAYA_MODEL_ID,
	};
}

async function runLocalConnectionTest(
	store: DecisionStore,
	installer: LocalLayaInstallerPort,
	bridge: LocalLayaBridge,
	syncBridge: (status: LocalLayaStatusView) => Promise<boolean>,
	emitProgress: (status: LocalLayaStatusView) => void,
	enabled?: boolean,
): Promise<LocalLayaConnectionResult> {
	const settings = await store.readSettings();
	const isEnabled = enabled ?? settings.enabled;
	const status = await installer.getStatus();
	if (!(await syncBridge(status))) {
		return {
			ok: false,
			enabled: isEnabled,
			latencyMs: 0,
			reason: "disabled",
			message: LOCAL_NOT_INSTALLED_MSG,
		};
	}
	const warmup = await bridge.testWarmup();
	const latencyMs = Math.max(0, Math.round(warmup.latencyMs));
	if (!warmup.ok) {
		return {
			ok: false,
			enabled: isEnabled,
			latencyMs,
			model: warmup.model,
			reason: "network",
			message: warmup.error ?? "本地 Laya 模型热身失败",
		};
	}
	emitProgress(await installer.getStatus());
	return { ok: true, enabled: isEnabled, latencyMs, model: warmup.model, availableModels: [warmup.model] };
}

async function resolveLocalEndpoint(
	store: DecisionStore,
	installer: LocalLayaInstallerPort,
	bridge: LocalLayaBridge,
	syncBridge: (status: LocalLayaStatusView) => Promise<boolean>,
): Promise<LocalLayaEndpoint | null> {
	try {
		const settings = await store.readSettings();
		if (settings.engine !== "laya-local") return null;
		const status = await installer.getStatus();
		return (await syncBridge(status)) ? await bridge.getEndpoint() : null;
	} catch (error) {
		log.warn("local laya endpoint unavailable", { error: String(error) });
		return null;
	}
}

async function runSilentWarmup(
	store: DecisionStore,
	installer: LocalLayaInstallerPort,
	bridge: LocalLayaBridge,
	syncBridge: (status: LocalLayaStatusView) => Promise<boolean>,
): Promise<boolean> {
	try {
		if (bridge.getWorkerPid() !== null) return true;
		const settings = await store.readSettings();
		if (!settings.enabled || settings.engine !== "laya-local") return false;
		const status = await installer.getStatus();
		if (!(await syncBridge(status))) return false;
		const warmup = await bridge.testWarmup();
		if (!warmup.ok) {
			log.debug("local laya background warmup skipped", { error: warmup.error });
			return false;
		}
		log.debug("local laya background warmup ready", { latencyMs: Math.round(warmup.latencyMs) });
		return true;
	} catch (error) {
		log.debug("local laya background warmup failed", { error: String(error) });
		return false;
	}
}

function buildRuntimePorts(
	store: DecisionStore,
	installer: LocalLayaInstallerPort,
	bridge: LocalLayaBridge,
	syncBridge: (status: LocalLayaStatusView) => Promise<boolean>,
	emitProgress: (status: LocalLayaStatusView) => void,
	listeners: Set<(status: LocalLayaStatusView) => void>,
	unsubscribeInstaller: () => void,
): LocalLayaRuntime {
	const cancel = async () => installer.cancel();
	const importLocalModelDir = async (dirPath: string): Promise<LocalLayaStatusView> => {
		const status = await installer.importLocalModelDir(dirPath);
		await syncBridge(status);
		emitProgress(status);
		return status;
	};
	return {
		getStatus: () => installer.getStatus(),
		install: async () => {
			await bridge.stopWorker();
			const status = await installer.install();
			await syncBridge(status);
			emitProgress(status);
			return status;
		},
		cancel,
		cancelInstall: cancel,
		uninstall: async () => {
			await bridge.reconfigure({ modelDir: "" });
			return installer.uninstall();
		},
		importLocalModelDir,
		importLocalModel: importLocalModelDir,
		onProgress: (cb) => {
			listeners.add(cb);
			return () => void listeners.delete(cb);
		},
		resolveActiveEndpoint: () => resolveLocalEndpoint(store, installer, bridge, syncBridge),
		testConnection: (enabled?: boolean) =>
			runLocalConnectionTest(store, installer, bridge, syncBridge, emitProgress, enabled),
		warmupIfInstalled: () => runSilentWarmup(store, installer, bridge, syncBridge),
		getWorkerPid: () => bridge.getWorkerPid(),
		dispose: async () => {
			unsubscribeInstaller();
			listeners.clear();
			await installer.cancel();
			await bridge.dispose();
		},
	};
}

/** Creates the unified Local Laya runtime (installer + loopback worker bridge). */
export function createLocalLayaRuntime(options: LocalLayaRuntimeOptions): LocalLayaRuntime {
	const store = options.store ?? createDecisionStore(options.agentDir);
	const rootDir = () => options.rootDir ?? join(droneDir(options.agentDir()), "local-laya");
	const runtimeDir = () => join(rootDir(), "runtime");
	const listeners = new Set<(status: LocalLayaStatusView) => void>();
	const emitProgress = (status: LocalLayaStatusView) => {
		for (const cb of listeners) cb(status);
	};
	let installerRef: LocalLayaInstallerPort | undefined;
	const bridge = new LocalLayaBridge({
		modelDir: "",
		runtimeDir: runtimeDir(),
		modelId: options.manifest?.modelId ?? LOCAL_LAYA_MODEL_ID,
		...options.bridgeOverrides,
		onStateChange: () => {
			void installerRef
				?.getStatus()
				.then(emitProgress)
				.catch(() => undefined);
		},
	});
	const installer = createLocalLayaInstaller({
		...options,
		store,
		isWorkerRunning: () => bridge.getRuntimeState() === "running",
	});
	installerRef = installer;
	const unsubscribeInstaller = installer.onProgress(emitProgress);
	const syncBridge = async (status: LocalLayaStatusView): Promise<boolean> => {
		if (!status.installed || !status.runtimeReady || !status.modelDir) return false;
		await bridge.reconfigure(buildBridgePatch(status, runtimeDir(), options.bridgeOverrides));
		return true;
	};
	return buildRuntimePorts(
		store,
		installer,
		bridge,
		syncBridge,
		emitProgress,
		listeners,
		unsubscribeInstaller,
	);
}
