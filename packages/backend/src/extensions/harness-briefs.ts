import type { ResourceBriefGeneration, ResourceBriefInput, ResourceBriefView } from "@drone/shared";
import { briefsFile, createBriefService, createBriefStore } from "@drone/shared/harness-contracts/node";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { getAgentDir } from "../session-engine/sdk";
import { summaryCompleter } from "../session-engine/summary-model";

/** The settings page's resource briefs (`ResourceBriefsContract`). */
export interface ResourceBriefServicePort {
	get(items: readonly ResourceBriefInput[]): Promise<Record<string, ResourceBriefView>>;
	generate(items: readonly ResourceBriefInput[]): Promise<ResourceBriefGeneration>;
	set(key: string, zh: string): Promise<ResourceBriefView | null>;
}

export interface ResourceBriefHost {
	/** The model runtime memory summaries use. */
	getModelRuntime(): Promise<ModelRuntime>;
	/** Settings › Model providers › summary model (`provider/model`); unset = no briefs are generated. */
	getSummaryModel(): Promise<string | undefined>;
}

/**
 * Session-less forwarder to the harness's brief library (T770): the same `drone/resource-briefs.json` the
 * router fills, with the host's summary completion. The brief prompt, store and checks live in the harness.
 */
export function createHostResourceBriefs(
	host: ResourceBriefHost,
	agentDir: string = getAgentDir(),
): ResourceBriefServicePort {
	const service = createBriefService({
		store: createBriefStore(briefsFile(agentDir)),
		complete: summaryCompleter(
			() => host.getModelRuntime(),
			() => host.getSummaryModel(),
		),
	});
	return {
		get: async (items) => service.get(items),
		generate: (items) => service.generate(items),
		set: (key, zh) => service.set(key, zh),
	};
}
