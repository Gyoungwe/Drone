import { dirname } from "node:path";
import type { ModelPrefs, SubagentThinkingLevel } from "@drone/shared";
import { ModelPrefsService } from "./model-prefs";
import { readSearchModel, writeSearchModel } from "./search-model";
import { readTranslationModel, writeTranslationModel } from "./translation-model";

/**
 * Model settings domain service.
 *
 * This service owns the durable, user-level model preferences store and is
 * composed directly by the host. The service has no session or Electron
 * dependencies, so a future standalone host can reuse it independently.
 */
export interface ModelSettingsServicePort {
	getPrefs(): Promise<ModelPrefs>;
	setModelHidden(provider: string, modelId: string, hidden: boolean): Promise<ModelPrefs>;
	setModelsHidden(provider: string, modelIds: string[], hidden: boolean): Promise<ModelPrefs>;
	setProviderHidden(provider: string, hidden: boolean): Promise<ModelPrefs>;
	setSubagentModel(agent: string, modelRef: string | null): Promise<ModelPrefs>;
	getSubagentModel(agent: string): Promise<string | undefined>;
	setSubagentThinking(agent: string, level: SubagentThinkingLevel | null): Promise<ModelPrefs>;
	setBackgroundReviewerModel(enabled: boolean): Promise<ModelPrefs>;
	setSummaryModel(modelRef: string | null): Promise<string | null>;
	getSummaryModel(): Promise<string | undefined>;
	getSearchModel(): Promise<string | null>;
	setSearchModel(modelRef: string | null): Promise<string | null>;
	getTranslationModel(): Promise<string | null>;
	setTranslationModel(modelRef: string | null): Promise<string | null>;
	getSubagentThinking(agent: string): Promise<SubagentThinkingLevel | undefined>;
}

export class ModelSettingsService implements ModelSettingsServicePort {
	private readonly prefs: ModelPrefsService;
	private readonly agentDir: string;

	constructor(configPath: string, agentDir?: string) {
		this.prefs = new ModelPrefsService(configPath);
		this.agentDir = agentDir ?? dirname(dirname(configPath));
	}

	getPrefs(): Promise<ModelPrefs> {
		return this.prefs.getPrefs();
	}

	setModelHidden(provider: string, modelId: string, hidden: boolean): Promise<ModelPrefs> {
		return this.prefs.setModelHidden(provider, modelId, hidden);
	}

	setModelsHidden(provider: string, modelIds: string[], hidden: boolean): Promise<ModelPrefs> {
		return this.prefs.setModelsHidden(provider, modelIds, hidden);
	}

	setProviderHidden(provider: string, hidden: boolean): Promise<ModelPrefs> {
		return this.prefs.setProviderHidden(provider, hidden);
	}

	setSubagentModel(agent: string, modelRef: string | null): Promise<ModelPrefs> {
		return this.prefs.setSubagentModel(agent, modelRef);
	}

	getSubagentModel(agent: string): Promise<string | undefined> {
		return this.prefs.getSubagentModel(agent);
	}

	setSubagentThinking(agent: string, level: SubagentThinkingLevel | null): Promise<ModelPrefs> {
		return this.prefs.setSubagentThinking(agent, level);
	}

	getSubagentThinking(agent: string): Promise<SubagentThinkingLevel | undefined> {
		return this.prefs.getSubagentThinking(agent);
	}

	setBackgroundReviewerModel(enabled: boolean): Promise<ModelPrefs> {
		return this.prefs.setBackgroundReviewerModel(enabled);
	}

	setSummaryModel(modelRef: string | null): Promise<string | null> {
		return this.prefs.setSummaryModel(modelRef);
	}

	getSummaryModel(): Promise<string | undefined> {
		return this.prefs.getSummaryModel();
	}

	getSearchModel(): Promise<string | null> {
		return readSearchModel(this.agentDir);
	}

	setSearchModel(modelRef: string | null): Promise<string | null> {
		return writeSearchModel(this.agentDir, modelRef);
	}

	getTranslationModel(): Promise<string | null> {
		return readTranslationModel(this.agentDir);
	}

	setTranslationModel(modelRef: string | null): Promise<string | null> {
		return writeTranslationModel(this.agentDir, modelRef);
	}
}
