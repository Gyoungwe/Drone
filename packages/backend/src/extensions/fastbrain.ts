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
	};
	localLaya: {
		getStatus(): Promise<LocalLayaStatusView>;
		install(): Promise<LocalLayaStatusView>;
		cancel(): Promise<void>;
		uninstall(): Promise<LocalLayaStatusView>;
		importLocalModelDir(dir: string): Promise<LocalLayaStatusView>;
		onProgress(cb: (status: LocalLayaStatusView) => void): () => void;
		dispose(): Promise<void>;
	};
	screen: RoutineScreen;
};
/** Sessionless desktop actions may only open a user-installed, enabled npm extension. */
function enabledPackage(dir: string) {
	const root = join(dir, "npm", "node_modules", "@gyoungwe", "pi-fastbrain");
	if (!existsSync(join(root, "package.json"))) return;
	const configured = SettingsManager.create(dir, dir).getGlobalSettings().packages ?? [];
	if (
		!configured.some(
			(entry) => typeof entry === "string" && /^npm:@gyoungwe\/pi-fastbrain(?:@[^/]+)?$/.test(entry),
		)
	)
		return;
	return createRequire(join(root, "package.json"));
}

type Mode = "local" | "jev" | null;
type Status = { mode: Mode; keySet: boolean };
interface Config {
	read(): Promise<Status>;
	setMode(mode: Mode): Promise<Status>;
	setKey(key: string | null): Promise<Status>;
}

export function fastbrainConfig(dir: string): Config | undefined {
	const load = enabledPackage(dir);
	return load?.("@gyoungwe/pi-fastbrain/config").openConfig(() => dir);
}

export function loadFastbrain(agentDir: () => string): Service | undefined {
	const load = enabledPackage(agentDir());
	if (!load) return;
	try {
		const library = load("@gyoungwe/pi-fastbrain/service");
		return library.openService(agentDir);
	} catch {
		console.warn("Optional pi-fastbrain service unavailable");
		return undefined;
	}
}
