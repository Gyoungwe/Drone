import { createArtifactCommentHandlers } from "./handlers/artifact-comments";
import { createHarnessConfigHandlers } from "./handlers/harness-config";
import { createKnowledgeHandlers } from "./handlers/knowledge";
import { createLiteratureHandlers } from "./handlers/literature";
import { createMemoryHandlers } from "./handlers/memory";
import { createOpsHandlers } from "./handlers/ops";
import { createResearchPlanHandlers } from "./handlers/research-plans";
import { createTelemetryHandlers } from "./handlers/session-telemetry";
import { createSessionHandlers } from "./handlers/sessions";
import { createSettingsHandlers } from "./handlers/settings";
import { createUpdateHandlers } from "./handlers/updates";
import { createWorkspaceHandlers } from "./handlers/workspace";
import { type NshHostContext, NshHostError, type RpcHandler } from "./types";

export interface NshRouter {
	invoke(method: string, args: unknown[]): Promise<unknown>;
	listMethods(): string[];
}

/**
 * Builds the strict method-whitelist RPC router covering all `DroneClient` namespaces:
 * `sessions.*`, `workspace.*`, `knowledge.*`, `memory.*`, `literature.*`, `ops.*`,
 * `settings.*`, `extensions.*`, and `statusBar.*`.
 */
export function createNshRouter(ctx: NshHostContext): NshRouter {
	const handlers = new Map<string, RpcHandler>(
		Object.entries({
			...createSessionHandlers(ctx),
			...createArtifactCommentHandlers(ctx),
			...createWorkspaceHandlers(ctx),
			...createHarnessConfigHandlers(ctx),
			...createKnowledgeHandlers(ctx),
			...createMemoryHandlers(ctx),
			...createLiteratureHandlers(ctx),
			...createOpsHandlers(ctx),
			...createResearchPlanHandlers(ctx),
			...createSettingsHandlers(ctx),
			...createTelemetryHandlers(ctx),
			...createUpdateHandlers(ctx),
		}),
	);

	return {
		async invoke(method: string, args: unknown[]): Promise<unknown> {
			const handler = handlers.get(method);
			if (!handler) {
				throw new NshHostError("METHOD_NOT_FOUND", "Unknown RPC method");
			}
			return handler(...args);
		},
		listMethods(): string[] {
			return [...handlers.keys()].sort();
		},
	};
}
