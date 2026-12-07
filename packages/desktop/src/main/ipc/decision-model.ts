import type { BackendServices } from "@drone/backend";
import { type DecisionCorpusExportMode, DecisionModelContract } from "@drone/shared";
import { BrowserWindow, dialog } from "electron";
import { bindContract } from "./bind-contract";
import { assertMainFrame } from "./caller-guard";

const DECISION_MODEL_MUTATIONS = new Set([
	"saveDecisionModelSettings",
	"setDecisionModelApiKey",
	"clearDecisionModelApiKey",
	"testDecisionModelConnection",
	"exportDecisionCorpus",
	"clearDecisionCorpus",
	"resolveDecisionOutcome",
]);

async function pickCorpusExportPath(mode: DecisionCorpusExportMode): Promise<string | undefined> {
	const win = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
	const stamp = new Date().toISOString().slice(0, 10);
	const options = {
		title: mode === "clean-open" ? "Export Open/User-Outcome Jev Corpus" : "Export Full Jev Corpus",
		defaultPath: `jev-corpus-${mode}-${stamp}.jsonl`,
		filters: [{ name: "JSON Lines", extensions: ["jsonl"] }],
	};
	const result = win ? await dialog.showSaveDialog(win, options) : await dialog.showSaveDialog(options);
	return result.canceled || !result.filePath ? undefined : result.filePath;
}

export function registerDecisionModelIpc(
	services: Pick<BackendServices, "decisionModel"> & Partial<Pick<BackendServices, "decisionFeedback">>,
): void {
	const { decisionModel, decisionFeedback } = services;
	bindContract(
		DecisionModelContract,
		{
			getDecisionModelSettings: () => decisionModel.getSettings(),
			saveDecisionModelSettings: (input) => decisionModel.saveSettings(input),
			setDecisionModelApiKey: (key) => decisionModel.setApiKey(key),
			clearDecisionModelApiKey: () => decisionModel.clearApiKey(),
			testDecisionModelConnection: () => decisionModel.testConnection(),
			getDecisionCorpusStats: () => decisionModel.getCorpusStats(),
			exportDecisionCorpus: async (mode) => {
				const targetPath = await pickCorpusExportPath(mode);
				if (!targetPath) return { canceled: true, count: 0, mode };
				return decisionModel.exportCorpus(mode, targetPath);
			},
			clearDecisionCorpus: () => decisionModel.clearCorpus(),
			listPendingMemoryProposals: () => [...(decisionFeedback?.listPendingMemoryProposals() ?? [])],
			resolveDecisionOutcome: async (input) => {
				if (!decisionFeedback) return { recorded: false };
				const recorded = await decisionFeedback.resolveDecisionOutcome(input.question, input.traceId, {
					userAction: input.userAction,
					...(input.targetRoute ? { targetRoute: input.targetRoute } : {}),
				});
				return { recorded };
			},
		},
		{
			beforeInvoke: (event, _contract, method) => {
				if (DECISION_MODEL_MUTATIONS.has(method)) assertMainFrame(event, "Decision model", method);
			},
		},
	);
}
