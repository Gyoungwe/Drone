import { join } from "node:path";
import type {
	PluginScope,
	PluginsExportSidecarDatasetInput,
	PluginsOpenSidecarInput,
	PluginsSidecarActionInput,
	PluginsSidecarStatusDto,
	PluginsStopSidecarInput,
	PluginUiViewDto,
} from "@gyoungwe/drone-contracts/nsh-protocol";
import { computePluginAvailability, PluginRegistryStore } from "../../plugins/registry";
import { resolveSidecarOwnerPluginKey, SidecarSupervisor } from "../../sidecars/supervisor";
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

async function handleOpenSidecar(
	ctx: NshHostContext,
	supervisor: SidecarSupervisor,
	raw: unknown,
): Promise<PluginsSidecarStatusDto> {
	const input = asObj<PluginsOpenSidecarInput>(raw);
	if (!input.pluginKey?.trim() || !input.viewId?.trim()) {
		throw new NshHostError("INVALID_ARGS", "pluginKey and viewId are required");
	}
	const requestedKey = input.pluginKey.trim();
	const targetCwd = input.cwd ?? ctx.defaultCwd;
	const ownerKey = resolveSidecarOwnerPluginKey(requestedKey, input.viewId);
	const installed = new PluginRegistryStore(ctx.agentDir).read().plugins;
	const enabled = installed.some(
		(rec) =>
			(rec.pluginKey === ownerKey || rec.pluginKey === requestedKey) &&
			computePluginAvailability(rec, { cwd: targetCwd }).enabledInProject,
	);
	if (!enabled) {
		throw new NshHostError(
			"PLUGIN_NOT_ENABLED",
			`Plugin ${requestedKey} (owner ${ownerKey}) is not installed or enabled in this project`,
		);
	}
	const opened = await supervisor.open({
		pluginKey: requestedKey,
		viewId: input.viewId,
		cwd: targetCwd,
		...(input.sessionId ? { sessionId: input.sessionId } : {}),
		...(input.themeMode ? { themeMode: input.themeMode } : {}),
	});
	const issued = supervisor.issueBootstrapTicket(opened.instanceId);
	return { ...opened, bootstrapTicket: issued.ticket, csrfToken: issued.csrfToken };
}

/**
 * Create NSH RPC handlers for:
 * - `plugins.openSidecar`
 * - `plugins.stopSidecar`
 * - `plugins.sidecarStatus`
 * - `plugins.sidecarAction`
 * - `plugins.exportSidecarDataset`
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
			getAllowedExportRoots: () => [...ctx.workspaceRoots],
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
		"plugins.openSidecar": (raw: unknown) => handleOpenSidecar(ctx, supervisor, raw),
		"plugins.stopSidecar": async (raw?: unknown) => {
			await supervisor.stop(asObj<PluginsStopSidecarInput>(raw));
			return { ok: true as const };
		},
		"plugins.sidecarStatus": async (raw?: unknown) =>
			supervisor.status(raw && typeof raw === "object" ? (raw as PluginsStopSidecarInput) : undefined),
		"plugins.sidecarAction": async (raw: unknown) => {
			const input = asObj<PluginsSidecarActionInput>(raw);
			if (!input.instanceId?.trim() || !input.action?.trim()) {
				throw new NshHostError("INVALID_ARGS", "instanceId and action are required");
			}
			return supervisor.action(input);
		},
		"plugins.exportSidecarDataset": async (raw: unknown) => {
			const input = asObj<PluginsExportSidecarDatasetInput>(raw);
			if (!input.instanceId?.trim() || (input.format !== "xlsx" && input.format !== "csv")) {
				throw new NshHostError("INVALID_ARGS", "instanceId and format ('xlsx' | 'csv') are required");
			}
			return supervisor.exportDataset(input);
		},
	};

	return {
		supervisor,
		handlers,
		sidecarResolver: createPluginSidecarResolver(supervisor),
	};
}
