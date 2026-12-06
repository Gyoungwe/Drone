import {
	type BackendServices,
	createHostResourceBriefs,
	type ResourceBriefServicePort,
} from "@drone/backend";
import { ResourceBriefsContract } from "@drone/shared";
import { bindContract } from "./bind-contract";
import { assertMainFrame } from "./caller-guard";

/** 资源简介：读、用轻量摘要模型补齐、用户改写（与记忆摘要同一个模型运行时与摘要模型设置）。 */
export function registerResourceBriefsIpc(
	services: Pick<BackendServices, "sessionEngine" | "models">,
	briefs: ResourceBriefServicePort = createHostResourceBriefs({
		getModelRuntime: () => services.sessionEngine.getModelRuntime(),
		getSummaryModel: () => services.models.getSummaryModel(),
	}),
): void {
	bindContract(
		ResourceBriefsContract,
		{
			getResourceBriefs: (items) => briefs.get(items),
			generateResourceBriefs: (items) => briefs.generate(items),
			setResourceBrief: (key, zh) => briefs.set(key, zh),
		},
		{
			beforeInvoke: (event, _contract, method) => {
				if (method !== "getResourceBriefs") assertMainFrame(event, "Resource briefs", method);
			},
		},
	);
}
