import type {
	LocalEmbedStatusSnapshot,
	LocalEmbedUnloadResult,
} from "@gyoungwe/drone-contracts/nsh-protocol";
import { unavailableLocalEmbedStatus } from "../../extensions/local-embed-host";
import type { NshHostContext, RpcHandler } from "../types";

function resolveBridge(ctx: NshHostContext) {
	return ctx.backend.localEmbed;
}

/**
 * Registers backward-compatible NSH RPC handlers for the host-managed 384-dim local embedding worker:
 * `settings.localEmbedStatus`, `settings.localEmbedInstall`, `settings.localEmbedUpdate`,
 * and `settings.localEmbedUnload`.
 */
export function createLocalEmbedHandlers(ctx: NshHostContext): Record<string, RpcHandler> {
	const emitProgress = (status: LocalEmbedStatusSnapshot) => {
		ctx.emitEvent({ type: "local_embed_progress", status });
	};

	return {
		"settings.localEmbedStatus": async (): Promise<LocalEmbedStatusSnapshot> => {
			const bridge = resolveBridge(ctx);
			return bridge ? bridge.getStatusSnapshot() : unavailableLocalEmbedStatus("service-unavailable");
		},
		"settings.localEmbedInstall": async (): Promise<LocalEmbedStatusSnapshot> => {
			const bridge = resolveBridge(ctx);
			if (!bridge) return unavailableLocalEmbedStatus("service-unavailable");
			return bridge.install(emitProgress);
		},
		"settings.localEmbedUpdate": async (): Promise<LocalEmbedStatusSnapshot> => {
			const bridge = resolveBridge(ctx);
			if (!bridge) return unavailableLocalEmbedStatus("service-unavailable");
			return bridge.update(emitProgress);
		},
		"settings.localEmbedUnload": async (): Promise<LocalEmbedUnloadResult> => {
			const bridge = resolveBridge(ctx);
			if (!bridge) {
				return { unloaded: false, status: unavailableLocalEmbedStatus("service-unavailable") };
			}
			return bridge.unload();
		},
	};
}
