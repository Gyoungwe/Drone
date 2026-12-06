import type { BackendServices } from "@drone/backend";
import { BackgroundJobsContract } from "@drone/shared";
import { bindContract } from "./bind-contract";
import { assertMainFrame } from "./caller-guard";

export function registerBackgroundJobsIpc(services: Pick<BackendServices, "backgroundJobs">): void {
	const { backgroundJobs } = services;
	bindContract(
		BackgroundJobsContract,
		{
			getBackgroundJobsStatus: (cwd) => backgroundJobs.getStatus(cwd),
			setBackgroundJobsEnabled: (cwd, enabled) => backgroundJobs.setEnabled(cwd, enabled),
		},
		{
			beforeInvoke: (event, _contract, method) => {
				if (method !== "getBackgroundJobsStatus") assertMainFrame(event, "Background jobs", method);
			},
		},
	);
}
