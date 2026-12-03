import { join } from "node:path";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { getAgentDir } from "../session-engine/sdk";
import { summaryCompleter } from "../session-engine/summary-model";
import { droneDir } from "../storage/drone-dir";
import { createResourceBriefService, type ResourceBriefServicePort } from "./service";
import { createResourceBriefStore, RESOURCE_BRIEFS_FILE } from "./store";

export interface ResourceBriefHost {
	/** 与记忆摘要同一个模型运行时。 */
	getModelRuntime(): Promise<ModelRuntime>;
	/** 设置 › 模型提供商的轻量摘要模型（provider/model）；未设置 = 不生成简介。 */
	getSummaryModel(): Promise<string | undefined>;
}

/** 宿主组合：<agentDir>/drone/drone-resource-briefs.json + 轻量摘要模型（与记忆摘要同一条模型路径）。 */
export function createHostResourceBriefs(
	host: ResourceBriefHost,
	agentDir: string = getAgentDir(),
): ResourceBriefServicePort {
	return createResourceBriefService({
		store: createResourceBriefStore(join(droneDir(agentDir), RESOURCE_BRIEFS_FILE)),
		complete: summaryCompleter(
			() => host.getModelRuntime(),
			() => host.getSummaryModel(),
		),
	});
}
