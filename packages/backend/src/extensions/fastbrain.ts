import { existsSync } from "node:fs";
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
	createLocalEmbedding?: () => HostLocalEmbeddingLike;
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
		return typeof library.createLocalEmbeddingService === "function"
			? { ...service, createLocalEmbedding: () => library.createLocalEmbeddingService({ agentDir }) }
			: service;
	} catch {
		console.warn("Optional pi-fastbrain service unavailable");
		return undefined;
	}
}
