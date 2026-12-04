/**
 * Library entry for the Drone host's settings page (no session): the same brief store and service the
 * router fills, with the host's own summary completion. Registers nothing.
 */
export { type BriefInput, briefKey } from "./brief-text.ts";
export {
	type BriefGeneration,
	type BriefService,
	type BriefView,
	createBriefService,
	type SummaryCompletion,
} from "./service.ts";
export { briefsFile, createBriefStore } from "./store.ts";
