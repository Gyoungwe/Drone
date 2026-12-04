import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerHarnessAgentsDir } from "./bots/agents-dir.ts";
import { registerPermissions } from "./permissions/extension.ts";

/**
 * Read-only entry for bot child sessions (`*.readonly.*`):
 * - Answers `pi-bots:agents.dirs/v1` so nested bot dispatches discover bundled research bots.
 * - Attaches permission guard (yields automatically when host inline permission-gate is active).
 */
export default function droneHarnessReadOnly(pi: ExtensionAPI): void {
	registerHarnessAgentsDir(pi);
	registerPermissions(pi, { registerCommand: false });
}
