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
export function loadFastbrain(agentDir: () => string): Service | undefined {
	const dir = agentDir();
	const root = join(dir, "npm", "node_modules", "@gyoungwe", "pi-fastbrain");
	if (!existsSync(join(root, "package.json"))) return;
	const configured = SettingsManager.create(dir, dir).getGlobalSettings().packages ?? [];
	if (
		!configured.some(
			(entry) => typeof entry === "string" && /^npm:@gyoungwe\/pi-fastbrain(?:@[^/]+)?$/.test(entry),
		)
	)
		return;
	try {
		const library = createRequire(join(root, "package.json"))("@gyoungwe/pi-fastbrain/service");
		return library.openService(agentDir);
	} catch {
		console.warn("Optional pi-fastbrain service unavailable");
		return undefined;
	}
}
