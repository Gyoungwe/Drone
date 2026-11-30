import type { BackendServices } from "@drone/backend";
import { DecisionModelContract } from "@drone/shared";
import { bindContract } from "./bind-contract";

export function registerDecisionModelIpc(services: Pick<BackendServices, "decisionModel">): void {
	const { decisionModel } = services;
	bindContract(DecisionModelContract, {
		getDecisionModelSettings: () => decisionModel.getSettings(),
		saveDecisionModelSettings: (input) => decisionModel.saveSettings(input),
		setDecisionModelApiKey: (key) => decisionModel.setApiKey(key),
		clearDecisionModelApiKey: () => decisionModel.clearApiKey(),
		testDecisionModelConnection: () => decisionModel.testConnection(),
	});
}
