import { randomBytes } from "node:crypto";
import {
	closeSync,
	existsSync,
	constants as fsConstants,
	lstatSync,
	mkdirSync,
	openSync,
	readFileSync,
	renameSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import type {
	DecisionModelApi,
	DecisionOutcomeQuestion,
	LocalLayaStatusView,
	ResolveDecisionOutcomeInput,
} from "@drone/shared";
import type { RoutineScreen } from "../dispatch/dispatcher";
import { SettingsManager } from "../session-engine/sdk";
import type { HostLocalEmbeddingLike } from "./local-embed-host";
import {
	ALLOWED_LOCAL_EMBED_MODELS,
	DEFAULT_LOCAL_EMBED_MODEL,
	sanitizeLocalEmbedError,
} from "./local-embed-status";

function isSymlinkPath(path: string): boolean {
	try {
		return lstatSync(path).isSymbolicLink();
	} catch {
		return false;
	}
}

export function readSelectedLocalEmbedModel(agentDir: string): string {
	const droneDir = join(agentDir, "drone");
	const embedDir = join(droneDir, "local-embed");
	const filePath = join(embedDir, "selected-model.json");
	if (isSymlinkPath(droneDir) || isSymlinkPath(embedDir) || isSymlinkPath(filePath)) {
		return DEFAULT_LOCAL_EMBED_MODEL;
	}
	let fd: number | undefined;
	try {
		const stat = lstatSync(filePath);
		if (!stat.isFile() || stat.size > 4096) return DEFAULT_LOCAL_EMBED_MODEL;
		fd = openSync(filePath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
		const parsed = JSON.parse(readFileSync(fd, "utf8")) as unknown;
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
			return DEFAULT_LOCAL_EMBED_MODEL;
		}
		const raw = (parsed as Record<string, unknown>).modelId;
		if (typeof raw !== "string") return DEFAULT_LOCAL_EMBED_MODEL;
		const trimmed = raw.trim();
		return ALLOWED_LOCAL_EMBED_MODELS.has(trimmed) ? trimmed : DEFAULT_LOCAL_EMBED_MODEL;
	} catch {
		return DEFAULT_LOCAL_EMBED_MODEL;
	} finally {
		if (fd !== undefined) {
			try {
				closeSync(fd);
			} catch {
				// Ignore close errors on read.
			}
		}
	}
}

export function writeSelectedLocalEmbedModel(agentDir: string, modelId: string): void {
	const trimmed = modelId.trim();
	if (!ALLOWED_LOCAL_EMBED_MODELS.has(trimmed)) return;
	const droneDir = join(agentDir, "drone");
	const embedDir = join(droneDir, "local-embed");
	const filePath = join(embedDir, "selected-model.json");
	if (isSymlinkPath(droneDir) || isSymlinkPath(embedDir) || isSymlinkPath(filePath)) return;
	let tmpPath: string | undefined;
	let fd: number | undefined;
	try {
		mkdirSync(embedDir, { recursive: true, mode: 0o700 });
		if (isSymlinkPath(droneDir) || isSymlinkPath(embedDir) || isSymlinkPath(filePath)) return;
		tmpPath = join(
			embedDir,
			`.selected-model.${process.pid}.${Date.now()}.${randomBytes(4).toString("hex")}.tmp`,
		);
		fd = openSync(
			tmpPath,
			fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW ?? 0),
			0o600,
		);
		writeFileSync(fd, `${JSON.stringify({ modelId: trimmed })}\n`, "utf8");
		closeSync(fd);
		fd = undefined;
		renameSync(tmpPath, filePath);
		tmpPath = undefined;
	} catch (error) {
		console.warn(
			"[local-embed] failed to persist selected model:",
			sanitizeLocalEmbedError(error, "write-failed"),
		);
	} finally {
		if (fd !== undefined) {
			try {
				closeSync(fd);
			} catch {
				// Ignore close errors.
			}
		}
		if (tmpPath) {
			try {
				unlinkSync(tmpPath);
			} catch {
				// Ignore cleanup errors.
			}
		}
	}
}

type Service = {
	decisionModel: {
		getSettings: DecisionModelApi["getDecisionModelSettings"];
		saveSettings: DecisionModelApi["saveDecisionModelSettings"];
		setApiKey: DecisionModelApi["setDecisionModelApiKey"];
		clearApiKey: DecisionModelApi["clearDecisionModelApiKey"];
		testConnection: DecisionModelApi["testDecisionModelConnection"];
		getCorpusStats: DecisionModelApi["getDecisionCorpusStats"];
		exportCorpus(
			mode: Parameters<DecisionModelApi["exportDecisionCorpus"]>[0],
			dest: string,
		): ReturnType<DecisionModelApi["exportDecisionCorpus"]>;
		clearCorpus: DecisionModelApi["clearDecisionCorpus"];
		recordOutcome(
			question: DecisionOutcomeQuestion,
			id: string,
			outcome: Omit<ResolveDecisionOutcomeInput, "traceId" | "question">,
		): Promise<boolean>;
		decide?(request: { question: string; input: Record<string, unknown> }): Promise<unknown>;
	};
	localLaya: {
		getStatus(): Promise<LocalLayaStatusView>;
		install(): Promise<LocalLayaStatusView>;
		cancel(): Promise<void>;
		uninstall(): Promise<LocalLayaStatusView>;
		importLocalModelDir(dir: string): Promise<LocalLayaStatusView>;
		onProgress(cb: (status: LocalLayaStatusView) => void): () => void;
		resolveActiveEndpoint?(): Promise<{ baseUrl: string; apiKey: string; modelId: string } | null>;
		getWorkerPid?(): number | null;
		dispose(): Promise<void>;
	};
	localEmbedding?: HostLocalEmbeddingLike;
	createLocalEmbedding?: (modelId?: string) => HostLocalEmbeddingLike;
	saveSelectedModel?: (modelId: string) => void;
	selectedLocalEmbedModel?: string;
	screen: RoutineScreen;
};
/** Resolve user-installed enabled pi-fastbrain first, falling back to the bundled copy in extensionRoots. */
function enabledPackage(dir: string, extensionRoots?: readonly string[]) {
	const root = join(dir, "npm", "node_modules", "@gyoungwe", "pi-fastbrain");
	if (existsSync(join(root, "package.json"))) {
		const configured = SettingsManager.create(dir, dir).getGlobalSettings().packages ?? [];
		if (
			configured.some(
				(entry) => typeof entry === "string" && /^npm:@gyoungwe\/pi-fastbrain(?:@[^/]+)?$/.test(entry),
			)
		) {
			return createRequire(join(root, "package.json"));
		}
	}
	if (extensionRoots) {
		for (const modules of extensionRoots) {
			const bundledPkg = join(modules, "@gyoungwe", "pi-fastbrain", "package.json");
			if (existsSync(bundledPkg)) return createRequire(bundledPkg);
		}
	}
	return undefined;
}

export function hasBundledFastbrain(extensionRoots: readonly string[]): boolean {
	for (const modules of extensionRoots) {
		const bundledPkg = join(modules, "@gyoungwe", "pi-fastbrain", "package.json");
		if (!existsSync(bundledPkg)) continue;
		try {
			const req = createRequire(bundledPkg);
			req.resolve("@gyoungwe/pi-fastbrain/config");
			req.resolve("@gyoungwe/pi-fastbrain/service");
			return true;
		} catch {
			return false;
		}
	}
	return false;
}

type Mode = "local" | "jev" | null;
type Status = { mode: Mode; keySet: boolean };
interface Config {
	read(): Promise<Status>;
	setMode(mode: Mode): Promise<Status>;
	setKey(key: string | null): Promise<Status>;
}

export function fastbrainConfig(dir: string, extensionRoots?: readonly string[]): Config | undefined {
	const load = enabledPackage(dir, extensionRoots);
	return load?.("@gyoungwe/pi-fastbrain/config").openConfig(() => dir);
}

export function loadFastbrain(
	agentDir: () => string,
	extensionRoots?: readonly string[],
): Service | undefined {
	const load = enabledPackage(agentDir(), extensionRoots);
	if (!load) return;
	try {
		const library = load("@gyoungwe/pi-fastbrain/service");
		const service = library.openService(agentDir);
		if (typeof library.createLocalEmbeddingService !== "function") return service;
		const createLocalEmbedding = (modelId?: string): HostLocalEmbeddingLike =>
			library.createLocalEmbeddingService({ agentDir, ...(modelId ? { modelId } : {}) });
		const saveSelectedModel = (modelId: string): void => {
			writeSelectedLocalEmbedModel(agentDir(), modelId);
		};
		const selectedModel = readSelectedLocalEmbedModel(agentDir());
		let localEmbedding: HostLocalEmbeddingLike | undefined = service.localEmbedding;
		if (selectedModel !== DEFAULT_LOCAL_EMBED_MODEL) {
			const previous = localEmbedding;
			localEmbedding = createLocalEmbedding(selectedModel);
			void previous?.dispose().catch(() => undefined);
		}
		return {
			...service,
			localEmbedding,
			createLocalEmbedding,
			saveSelectedModel,
			selectedLocalEmbedModel: selectedModel,
		};
	} catch {
		console.warn("Optional pi-fastbrain service unavailable");
		return undefined;
	}
}
