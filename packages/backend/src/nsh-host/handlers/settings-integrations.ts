import { join } from "node:path";
import { readBuiltinMcpState } from "../../session-engine/extension-inventory";
import { ensureBuiltinMcpEnabled, hasThirdPartyMcpExtension } from "../../session-engine/mcp-config";
import { mcpSettings, runtimeProviderToken } from "../../session-engine/mcp-settings";
import { SettingsManager } from "../../session-engine/sdk";
import {
	type IntegrationToggleEntry,
	type McpIntegrationScopeMeta,
	type McpStatusSnapshot,
	type NshHostContext,
	NshHostError,
	type RpcHandler,
} from "../types";
import {
	addMcpServerStructured,
	detectAcpIntegrations,
	formatMcpEntry,
	type McpServerInput,
	updateMcpServerStructured,
} from "./acp-detect";
import { connectorCatalogHandlers } from "./connectors-catalog";
import { nativePrompt } from "./native-auth";
import { authorizeConnectorWithLoopback } from "./oauth-loopback";
import { type ProjectScope, resolveProjectScope } from "./project-scope";
import { createMcpActionHandlers } from "./settings-mcp-actions";
import { readUsageStatsSafe } from "./settings-usage";
import { hydrateMcp } from "./settings-usage-cleanup";

/** Without a cwd Settings keeps its old view: the global mcp.json only, no project. */
function mcpScope(ctx: NshHostContext, rawCwd: unknown): ProjectScope {
	if (rawCwd === undefined || rawCwd === null || rawCwd === "")
		return { cwd: ctx.agentDir, projectTrusted: false };
	return resolveProjectScope(ctx, rawCwd, ctx.agentDir);
}

function scopedApi(ctx: NshHostContext, scope: ProjectScope) {
	const engine = ctx.backend.sessionEngine;
	return mcpSettings(ctx.agentDir, {
		...scope,
		...(engine ? { providerToken: runtimeProviderToken(() => engine.getModelRuntime()) } : {}),
	});
}

export function readMcpStatus(ctx: NshHostContext, scope: ProjectScope): McpStatusSnapshot {
	const state = readBuiltinMcpState({ ...scope, agentDir: ctx.agentDir });
	const globalSettings = SettingsManager.create(scope.cwd, ctx.agentDir, {
		projectTrusted: false,
	}).getGlobalSettings();
	const config = mcpSettings(ctx.agentDir, scope).readConfig();
	return {
		cwd: scope.cwd,
		projectTrusted: scope.projectTrusted,
		builtinMcpEnabled: state.enabled,
		...(state.disabledBy ? { builtinMcpDisabledBy: state.disabledBy } : {}),
		thirdPartyMcp: hasThirdPartyMcpExtension(
			ctx.agentDir,
			{ ...globalSettings },
			scope.projectTrusted ? scope.cwd : undefined,
		),
		globalConfig: join(ctx.agentDir, "mcp.json"),
		...(config.projectConfig ? { projectConfig: config.projectConfig } : {}),
		errors: config.errors,
	};
}

function mcpRows(
	ctx: NshHostContext,
	scope: ProjectScope,
): Array<IntegrationToggleEntry & McpIntegrationScopeMeta> {
	const { enabled: builtinMcpEnabled } = readBuiltinMcpState({ ...scope, agentDir: ctx.agentDir });
	return mcpSettings(ctx.agentDir, scope)
		.list()
		.map((entry) => ({
			...formatMcpEntry(entry),
			scope: entry.scope === "project" ? "project" : "global",
			...(entry.override ? { overriddenByProject: true } : {}),
			configPath: entry.override ?? entry.source,
			builtinMcpEnabled,
		}));
}

export function integrationSettings(ctx: NshHostContext): Record<string, RpcHandler> {
	const api = mcpSettings(ctx.agentDir);
	const reload = () => ctx.backend.sessions?.reloadMcpSessions?.();
	return {
		"settings.listIntegrations": async (rawCwd) => [
			...(await detectAcpIntegrations(ctx)),
			...hydrateMcp(mcpRows(ctx, mcpScope(ctx, rawCwd)), readUsageStatsSafe(ctx.agentDir)),
		],
		"settings.getMcpStatus": async (rawCwd) => readMcpStatus(ctx, mcpScope(ctx, rawCwd)),
		"settings.enableBuiltinMcp": async (rawCwd) => {
			const scope = mcpScope(ctx, rawCwd);
			ensureBuiltinMcpEnabled(ctx.agentDir, scope.projectTrusted ? scope.cwd : undefined);
			await reload();
			return readMcpStatus(ctx, scope);
		},
		"settings.addMcpServer": async (rawInput) => {
			if (rawInput && typeof rawInput === "object" && !Array.isArray(rawInput)) {
				const created = await addMcpServerStructured(ctx.agentDir, rawInput as McpServerInput);
				await reload();
				return created;
			}
			const name = await nativePrompt({ message: "MCP · 服务器名称", visible: true });
			const url = await nativePrompt({ message: "MCP · HTTPS URL", visible: true });
			const created = await addMcpServerStructured(ctx.agentDir, { name, transport: "https", url });
			await reload();
			return created;
		},
		"settings.updateMcpServer": async (rawName, rawPatch) => {
			const updated = await updateMcpServerStructured(ctx.agentDir, rawName, rawPatch);
			await reload();
			return updated;
		},
		"settings.removeMcpServer": async (id) => {
			api.remove(id);
			await reload();
		},
		"settings.toggleIntegration": async (id, enabled, rawCwd) => {
			if (typeof enabled !== "boolean") throw new NshHostError("INVALID_ARGS", "Expected boolean");
			if (typeof id === "string" && id.startsWith("acp:"))
				throw new NshHostError("UNSUPPORTED", "ACP integrations are detected only; nothing to switch");
			const scope = mcpScope(ctx, rawCwd);
			const entry = mcpSettings(ctx.agentDir, scope).toggle(id, enabled);
			await reload();
			return mcpRows(ctx, scope).find((row) => row.id === entry.name) ?? formatMcpEntry(entry);
		},
		"settings.listMcpTools": (id, rawCwd) =>
			scopedApi(ctx, mcpScope(ctx, rawCwd))
				.tools(id)
				.catch(() => {
					throw new NshHostError("MCP_UNAVAILABLE", "Tool inventory unavailable. Check /mcp");
				}),
		"settings.listConnectors": api.connectors,
		"settings.authorizeConnector": async (id) => {
			try {
				await authorizeConnectorWithLoopback({
					id,
					authorize: api.authorize,
					openBrowser: async (url) => {
						await nativePrompt({ url });
					},
					manualPrompt: (signal) => nativePrompt({ message: "OAuth · 回调地址" }, signal),
				});
				await reload();
			} catch {
				throw new NshHostError("AUTH_FAILED", "Connector authorization incomplete");
			}
		},
		...createMcpActionHandlers({
			list: api.list,
			tools: (name) => scopedApi(ctx, mcpScope(ctx, undefined)).tools(name),
			reload,
		}),
		...connectorCatalogHandlers(ctx),
	};
}
