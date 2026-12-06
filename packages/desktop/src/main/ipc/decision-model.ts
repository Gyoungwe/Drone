import type { BackendServices } from "@drone/backend";
import { DecisionModelContract } from "@drone/shared";
import { bindContract } from "./bind-contract";
import { assertMainFrame } from "./caller-guard";

const DECISION_MODEL_MUTATIONS = new Set([
	"saveDecisionModelSettings",
	"setDecisionModelApiKey",
	"clearDecisionModelApiKey",
	"testDecisionModelConnection",
]);

export function registerDecisionModelIpc(services: Pick<BackendServices, "decisionModel">): void {
	const { decisionModel } = services;
	bindContract(
		DecisionModelContract,
		{
			getDecisionModelSettings: () => decisionModel.getSettings(),
			saveDecisionModelSettings: (input) => decisionModel.saveSettings(input),
			setDecisionModelApiKey: (key) => decisionModel.setApiKey(key),
			clearDecisionModelApiKey: () => decisionModel.clearApiKey(),
			testDecisionModelConnection: () => decisionModel.testConnection(),
		},
		{
			beforeInvoke: (event, _contract, method) => {
				if (DECISION_MODEL_MUTATIONS.has(method)) assertMainFrame(event, "Decision model", method);
			},
		},
	);
}
