import type { ResourceBriefGeneration, ResourceBriefInput, ResourceBriefView } from "@drone/shared";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { BRIEFS, type BriefQuery, SUMMARIZE } from "@gyoungwe/drone-contracts";
import { harnessRequests, respond } from "../session-engine/harness-requests";
import { getAgentDir } from "../session-engine/sdk";
import { summaryCompleter } from "../session-engine/summary-model";

/** The settings page's resource briefs (`ResourceBriefsContract`). */
export interface ResourceBriefServicePort {
	get(items: readonly ResourceBriefInput[]): Promise<Record<string, ResourceBriefView>>;
	generate(items: readonly ResourceBriefInput[]): Promise<ResourceBriefGeneration>;
	set(key: string, zh: string): Promise<ResourceBriefView | null>;
}

export interface ResourceBriefHost {
	bundled?: () => readonly import("./bundled").BundledExtensionPackage[];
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
	const complete = summaryCompleter(
		() => host.getModelRuntime(),
		() => host.getSummaryModel(),
	);
	const request = harnessRequests(host.bundled, (bus) =>
		respond(bus, SUMMARIZE, (args: Parameters<typeof complete>) => complete(...args)),
	);
	return {
		get: (items) => request(BRIEFS, { agentDir, op: "get", items } satisfies BriefQuery<ResourceBriefInput>),
		generate: (items) =>
			request(BRIEFS, { agentDir, op: "generate", items } satisfies BriefQuery<ResourceBriefInput>),
		set: (key, zh) =>
			request(BRIEFS, { agentDir, op: "set", key, zh } satisfies BriefQuery<ResourceBriefInput>),
	};
}
