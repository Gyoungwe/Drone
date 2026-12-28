import { join } from "node:path";
import type {
	PluginScope,
	PluginsOpenSidecarInput,
	PluginsSidecarActionInput,
	PluginsSidecarStatusDto,
	PluginsStopSidecarInput,
	PluginUiViewDto,
} from "@gyoungwe/drone-contracts/nsh-protocol";
import { SidecarSupervisor } from "../../sidecars/supervisor";
import { registerHostSidecarSupervisor } from "../../sidecars/viewers/session-tools";
import { type NshHostContext, NshHostError, type RpcHandler } from "../types";
import type { PluginHandlerDeps } from "./plugins";

const asObj = <T>(raw: unknown): T => (raw && typeof raw === "object" ? raw : {}) as T;

export interface PluginSidecarHandlersBundle {
	readonly supervisor: SidecarSupervisor;
	readonly handlers: Record<string, RpcHandler>;
	readonly sidecarResolver: NonNullable<PluginHandlerDeps["sidecarResolver"]>;
}

function emitSidecarStatusChanged(
	ctx: NshHostContext,
	status: PluginsSidecarStatusDto,
	scope: PluginScope,
	revision: number,
): void {
	ctx.emitEvent({
		type: "sidecar.statusChanged",
		scope,
		revision,
		instanceId: status.instanceId,
		viewId: status.viewId,
		status: status.state,
		pluginKey: status.pluginKey,
		...(status.sessionId ? { sessionId: status.sessionId } : {}),
	});
}

/**
 * Create `PluginHandlerDeps["sidecarResolver"]` backed by a `SidecarSupervisor`,
 * ready to plug directly into `createPluginHandlers(ctx, { sidecarResolver })`.
 */
export function createPluginSidecarResolver(
	supervisor: SidecarSupervisor,
): NonNullable<PluginHandlerDeps["sidecarResolver"]> {
	return {
		resolve: async (pluginKey: string, cwd?: string): Promise<readonly PluginUiViewDto[]> =>
			supervisor.resolveViewsForPlugin(pluginKey, cwd),
	};
}

/**
 * Create NSH RPC handlers for:
 * - `plugins.openSidecar`
 * - `plugins.stopSidecar`
 * - `plugins.sidecarStatus`
 * - `plugins.sidecarAction`
 */
export function createPluginSidecarHandlers(
	ctx: NshHostContext,
	existingSupervisor?: SidecarSupervisor,
): PluginSidecarHandlersBundle {
	let eventRevision = 0;
	const supervisor =
		existingSupervisor ??
		new SidecarSupervisor({
			baseDataDir: join(ctx.agentDir, "drone", "sidecars"),
			onReviewMessage: (instanceId, payload, scope) => {
				ctx.emitEvent({
					type: "sidecar.reviewSnippet",
					instanceId,
					...(scope?.pluginKey ? { pluginKey: scope.pluginKey } : {}),
					...(payload.viewId || scope?.viewId ? { viewId: payload.viewId ?? scope?.viewId } : {}),
					...(scope?.sessionId ? { sessionId: scope.sessionId } : {}),
					text: payload.reviewSnippet,
					locator: payload.locator,
					...(payload.recordId ? { recordId: payload.recordId } : {}),
					...(payload.sourceId ? { sourceId: payload.sourceId } : {}),
				});
			},
			onStatusChanged: (status) => {
				eventRevision += 1;
				emitSidecarStatusChanged(ctx, status, "project", eventRevision);
			},
		});

	const unregisterHostSupervisor = registerHostSidecarSupervisor(ctx.agentDir, supervisor);
	ctx.onClose?.(() => {
		unregisterHostSupervisor();
		void supervisor.disposeAll();
	});

	const handlers: Record<string, RpcHandler> = {
		"plugins.openSidecar": async (raw: unknown) => {
			const input = asObj<PluginsOpenSidecarInput>(raw);
			if (!input.pluginKey?.trim() || !input.viewId?.trim()) {
				throw new NshHostError("INVALID_ARGS", "pluginKey and viewId are required");
			}
			const opened = await supervisor.open({
				pluginKey: input.pluginKey.trim(),
				viewId: input.viewId,
				cwd: input.cwd ?? ctx.defaultCwd,
				...(input.sessionId ? { sessionId: input.sessionId } : {}),
				...(input.themeMode ? { themeMode: input.themeMode } : {}),
			});
			const issued = supervisor.issueBootstrapTicket(opened.instanceId);
			return { ...opened, bootstrapTicket: issued.ticket, csrfToken: issued.csrfToken };
		},
		"plugins.stopSidecar": async (raw?: unknown) => {
			const input = asObj<PluginsStopSidecarInput>(raw);
			await supervisor.stop(input);
			return { ok: true as const };
		},
		"plugins.sidecarStatus": async (raw?: unknown) => {
			const input = raw && typeof raw === "object" ? (raw as PluginsStopSidecarInput) : undefined;
			return supervisor.status(input);
		},
		"plugins.sidecarAction": async (raw: unknown) => {
			const input = asObj<PluginsSidecarActionInput>(raw);
			if (!input.instanceId?.trim() || !input.action?.trim()) {
				throw new NshHostError("INVALID_ARGS", "instanceId and action are required");
			}
			return supervisor.action(input);
		},
	};

	return {
		supervisor,
		handlers,
		sidecarResolver: createPluginSidecarResolver(supervisor),
	};
}
