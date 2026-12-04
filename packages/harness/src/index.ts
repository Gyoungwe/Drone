import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerPermissions } from "./permissions/extension.ts";
import { registerRouter } from "./router/extension.ts";

export {
	DEFAULT_JEV_MODEL,
	DEFAULT_JEV_THRESHOLD,
	type HostModelSettings,
	MODEL_SETTINGS_CHANNEL,
	type ModelSettingsRequest,
} from "./models/settings.ts";
export * from "./permissions/index.ts";
export {
	DEFAULT_POLL_INTERVAL_MS,
	RESIDENT_SKILLS,
	RETRIEVAL_ENTRY_CANDIDATES,
	type RouterOptions,
} from "./router/config.ts";
export { EXPANDED_ENTRY, type ExpandedRecord } from "./router/expand.ts";
export { HINT_MESSAGE, HINT_THRESHOLD, registerRouter } from "./router/extension.ts";
export { CONTRIBUTE_CHANNEL, type ContributeRequest, LOAD_TOOL } from "./router/router.ts";

/** Pi package entry: `pi install <path-to-packages/harness>` loads this with default options. */
export default function droneHarness(pi: ExtensionAPI): void {
	registerRouter(pi);
	registerPermissions(pi);
}
