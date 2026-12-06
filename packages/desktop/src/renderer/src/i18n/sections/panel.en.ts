import { enComputeV2 } from "./compute-v2.en";
import type { zhPanel } from "./panel.zh";

export const enPanel: typeof zhPanel = {
	subagents: {
		source: {
			builtin: "Built-in",
			user: "User",
			project: "Project",
		},
		untrusted: "Project · untrusted",
		errors: {
			untrusted: "{agent} is a project-level definition of an untrusted project and cannot be dispatched",
		},
		dispatchFailed: "Dispatch rejected: {error}",
		citeHeader: "Result from subagent {agent} ({time}):",
	},
	compute: {
		v2: enComputeV2,
	},
};
