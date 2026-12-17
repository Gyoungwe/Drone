import { SettingsManager } from "../../session-engine/sdk";
import type { NshHostContext } from "../types";

/**
 * Pi's own `defaultProvider` / `defaultModel` from the user's `settings.json` (read only). Project
 * settings are not consulted: a host-level default must not follow whichever folder the daemon started in.
 */
export function readPiDefaultModel(
	ctx: Pick<NshHostContext, "agentDir" | "defaultCwd">,
): { provider: string; modelId: string } | undefined {
	const settings = SettingsManager.create(ctx.defaultCwd, ctx.agentDir, { projectTrusted: false });
	const provider = settings.getDefaultProvider();
	const modelId = settings.getDefaultModel();
	return provider && modelId ? { provider, modelId } : undefined;
}
