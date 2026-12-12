import type { BackendServices } from "@drone/backend";
import {
	channelOf,
	type DecisionCorpusExportMode,
	DecisionModelContract,
	type LocalLayaStatusView,
} from "@drone/shared";
import { BrowserWindow, dialog } from "electron";
import { getAppWindows } from "../window";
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
	"installLocalLayaModel",
	"cancelLocalLayaInstall",
	"uninstallLocalLayaModel",
	"importLocalLayaModel",
]);

export interface LocalLayaIpcPort {
	getStatus(): Promise<LocalLayaStatusView>;
	install(): Promise<LocalLayaStatusView>;
	cancel(): Promise<void>;
	uninstall(): Promise<LocalLayaStatusView>;
	importLocalModelDir(dirPath: string): Promise<LocalLayaStatusView>;
	onProgress(cb: (status: LocalLayaStatusView) => void): () => void;
}

async function pickCorpusExportPath(mode: DecisionCorpusExportMode): Promise<string | undefined> {
	const win = BrowserWindow.getFocusedWindow() ?? getAppWindows()[0];
	const stamp = new Date().toISOString().slice(0, 10);
	const options = {
		title: mode === "clean-open" ? "Export Open/User-Outcome Jev Corpus" : "Export Full Jev Corpus",
		defaultPath: `jev-corpus-${mode}-${stamp}.jsonl`,
		filters: [{ name: "JSON Lines", extensions: ["jsonl"] }],
	};
	const result = win ? await dialog.showSaveDialog(win, options) : await dialog.showSaveDialog(options);
	return result.canceled || !result.filePath ? undefined : result.filePath;
}

async function pickLocalLayaModelDir(): Promise<string | undefined> {
	const win = BrowserWindow.getFocusedWindow() ?? getAppWindows()[0];
	const options = { properties: ["openDirectory" as const] };
	const result = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
	return result.canceled || result.filePaths.length === 0 ? undefined : result.filePaths[0];
}

function requireLocalLaya(port: LocalLayaIpcPort | undefined): LocalLayaIpcPort {
	if (!port) throw new Error("Local Laya installer service is unavailable");
	return port;
}

export function registerDecisionModelIpc(
	services: Pick<BackendServices, "decisionModel"> &
		Partial<Pick<BackendServices, "decisionFeedback">> & { readonly localLaya?: LocalLayaIpcPort },
	send?: (channel: string, payload: unknown) => void,
): () => void {
	const { decisionFeedback, localLaya } = services;
	const model = () => {
		if (!services.decisionModel) throw new Error("Install @gyoungwe/pi-fastbrain to enable task assistance");
		return services.decisionModel;
	};
	const unbind = bindContract(
		DecisionModelContract,
		{
			getDecisionModelSettings: () => model().getSettings(),
			saveDecisionModelSettings: (input) => model().saveSettings(input),
			setDecisionModelApiKey: (key) => model().setApiKey(key),
			clearDecisionModelApiKey: () => model().clearApiKey(),
			testDecisionModelConnection: () => model().testConnection(),
			getDecisionCorpusStats: () => model().getCorpusStats(),
			exportDecisionCorpus: async (mode) => {
				const targetPath = await pickCorpusExportPath(mode);
				if (!targetPath) return { canceled: true, count: 0, mode };
				return model().exportCorpus(mode, targetPath);
			},
			clearDecisionCorpus: () => model().clearCorpus(),
			listPendingMemoryProposals: () => [...(decisionFeedback?.listPendingMemoryProposals() ?? [])],
			resolveDecisionOutcome: async (input) => {
				if (!decisionFeedback) return { recorded: false };
				const recorded = await decisionFeedback.resolveDecisionOutcome(input.question, input.traceId, {
					userAction: input.userAction,
					...(input.targetRoute ? { targetRoute: input.targetRoute } : {}),
				});
				return { recorded };
			},
			installLocalLayaModel: () => requireLocalLaya(localLaya).install(),
			cancelLocalLayaInstall: async () => {
				await localLaya?.cancel();
			},
			uninstallLocalLayaModel: () => requireLocalLaya(localLaya).uninstall(),
			importLocalLayaModel: async (dirPath?: string) => {
				const port = requireLocalLaya(localLaya);
				const chosen = dirPath ?? (await pickLocalLayaModelDir());
				if (!chosen) return port.getStatus();
				return port.importLocalModelDir(chosen);
			},
		},
		{
			beforeInvoke: (event, _contract, method) => {
				if (DECISION_MODEL_MUTATIONS.has(method)) assertMainFrame(event, "Decision model", method);
			},
		},
	);
	const unsubscribe =
		localLaya && send
			? localLaya.onProgress((status) => send(channelOf(DecisionModelContract, "localLayaProgress"), status))
			: undefined;
	return () => {
		unbind();
		unsubscribe?.();
	};
}
