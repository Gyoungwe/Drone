import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerHarnessAgentsDir } from "./bots/agents-dir.ts";
import { registerPermissions } from "./permissions/extension.ts";
import { makeSlideInspectTool } from "./slides/index.ts";

/**
 * Read-only entry for bot child sessions (`*.readonly.*`):
 * - Answers `pi-bots:agents.dirs/v1` so nested bot dispatches discover bundled research bots.
 * - Attaches permission guard (yields automatically when host inline permission-gate is active).
 * - Registers read-only `slide_inspect` (never `slide_edit`) so the `review` bot can inspect decks.
 */
export default function droneHarnessReadOnly(pi: ExtensionAPI): void {
	registerHarnessAgentsDir(pi);
	registerPermissions(pi, { registerCommand: false });
	if (typeof pi.registerTool === "function") {
		pi.registerTool(makeSlideInspectTool(pi));
	}
}
