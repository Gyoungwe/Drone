import { join } from "node:path";
import type { McpReloadReceipt } from "../../services/session-resources";
import { readBuiltinMcpState } from "../../session-engine/extension-inventory";
import { ensureBuiltinMcpEnabled, hasThirdPartyMcpExtension } from "../../session-engine/mcp-config";
import { mcpSettings, runtimeProviderToken, sanitizeMcpError } from "../../session-engine/mcp-settings";
import { SettingsManager } from "../../session-engine/sdk";
import {
	type IntegrationToggleEntry,
	type McpIntegrationScopeMeta,
	type McpStatusSnapshot,
	type NshHostContext,
	NshHostError,
	type RpcHandler,
} from "../types";
import { detectAcpIntegrations } from "./acp-detect";
import { connectorCatalogHandlers } from "./connectors-catalog";
import {
	addMcpServerStructured,
	type McpCrudScope,
	removeMcpServerStructured,
	updateMcpServerStructured,
} from "./mcp-crud";
import { formatMcpEntry, type McpServerInput } from "./mcp-validation";
import { nativePrompt } from "./native-auth";
import { authorizeConnectorWithLoopback } from "./oauth-loopback";
import { type ProjectScope, resolveProjectScope } from "./project-scope";
import { createMcpActionHandlers } from "./settings-mcp-actions";
import { readUsageStatsSafe } from "./settings-usage";
import { hydrateMcp } from "./settings-usage-cleanup";

const EMPTY_RELOAD_RECEIPT: McpReloadReceipt = { reloaded: 0, deferred: 0, failed: [] };

/** Without a cwd Settings keeps its old view: the global mcp.json only, no project. */
function mcpScope(ctx: NshHostContext, rawCwd: unknown): ProjectScope {
	if (rawCwd === undefined || rawCwd === null || rawCwd === "")
		return { cwd: ctx.agentDir, projectTrusted: false };
	return resolveProjectScope(ctx, rawCwd, ctx.agentDir);
}

function parseCrudScope(
	ctx: NshHostContext,
	rawScope: unknown,
	rawCwd: unknown,
): { crudScope?: McpCrudScope; reloadCwd?: string } {
	if (rawScope !== undefined && rawScope !== "global" && rawScope !== "project") {
		throw new NshHostError("INVALID_ARGS", "Invalid MCP scope (expected 'global' or 'project')");
	}
	const hasCwd = rawCwd !== undefined && rawCwd !== null && rawCwd !== "";
	if (rawScope === "project") {
		if (!hasCwd) {
			throw new NshHostError("INVALID_ARGS", "Project cwd is required when scope is 'project'");
		}
		const resolved = resolveProjectScope(ctx, rawCwd, ctx.agentDir);
		return {
			crudScope: { scope: "project", cwd: resolved.cwd, projectTrusted: resolved.projectTrusted },
			reloadCwd: resolved.cwd,
		};
	}
	if (hasCwd) {
		const resolved = resolveProjectScope(ctx, rawCwd, ctx.agentDir);
		return {
			crudScope: {
				...(rawScope ? { scope: rawScope } : {}),
				cwd: resolved.cwd,
				projectTrusted: resolved.projectTrusted,
			},
			reloadCwd: rawScope === "global" ? undefined : resolved.cwd,
		};
	}
	return rawScope ? { crudScope: { scope: rawScope } } : {};
}

function scopedApi(ctx: NshHostContext, scope: ProjectScope) {
	const engine = ctx.backend.sessionEngine;
	return mcpSettings(ctx.agentDir, {
		...scope,
		...(engine ? { providerToken: runtimeProviderToken(() => engine.getModelRuntime()) } : {}),
	});
}

async function triggerReload(ctx: NshHostContext, targetCwd?: string): Promise<McpReloadReceipt> {
	const result = await ctx.backend.sessions?.reloadMcpSessions?.(targetCwd);
	if (
		result &&
		typeof result === "object" &&
		"reloaded" in result &&
		"deferred" in result &&
		"failed" in result
	) {
		return result as McpReloadReceipt;
	}
	return EMPTY_RELOAD_RECEIPT;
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

async function handleAddMcpServer(ctx: NshHostContext, rawInput: unknown, rawCwd: unknown) {
	if (rawInput && typeof rawInput === "object" && !Array.isArray(rawInput)) {
		const input = rawInput as McpServerInput & { cwd?: unknown; stdioCwd?: unknown };
		const scopeCwdFromInput =
			input.projectCwd === undefined && rawCwd === undefined && input.scope === "project"
				? input.cwd
				: undefined;
		const { crudScope, reloadCwd } = parseCrudScope(
			ctx,
			input.scope,
			input.projectCwd ?? rawCwd ?? scopeCwdFromInput,
		);
		const sanitizedInput: McpServerInput =
			scopeCwdFromInput !== undefined || input.stdioCwd !== undefined
				? { ...input, cwd: input.stdioCwd }
				: input;
		const created = await addMcpServerStructured(ctx.agentDir, sanitizedInput, crudScope);
		return {
			...created,
			reload: await triggerReload(ctx, created.scope === "project" ? reloadCwd : undefined),
		};
	}
	const name = await nativePrompt({ message: "MCP · 服务器名称", visible: true });
	const url = await nativePrompt({ message: "MCP · HTTPS URL", visible: true });
	const created = await addMcpServerStructured(ctx.agentDir, { name, transport: "https", url });
	return { ...created, reload: await triggerReload(ctx) };
}

async function handleUpdateMcpServer(
	ctx: NshHostContext,
	rawName: unknown,
	rawPatch: unknown,
	rawCwd: unknown,
) {
	const patchRec =
		rawPatch && typeof rawPatch === "object" && !Array.isArray(rawPatch)
			? (rawPatch as McpServerInput & { cwd?: unknown; stdioCwd?: unknown })
			: undefined;
	const scopeCwdFromPatch =
		patchRec?.projectCwd === undefined && rawCwd === undefined && patchRec?.scope === "project"
			? patchRec.cwd
			: undefined;
	const { crudScope, reloadCwd } = parseCrudScope(
		ctx,
		patchRec?.scope,
		patchRec?.projectCwd ?? rawCwd ?? scopeCwdFromPatch,
	);
	const sanitizedPatch =
		patchRec && (scopeCwdFromPatch !== undefined || patchRec.stdioCwd !== undefined)
			? { ...patchRec, cwd: patchRec.stdioCwd }
			: rawPatch;
	const updated = await updateMcpServerStructured(ctx.agentDir, rawName, sanitizedPatch, crudScope);
	const targetCwd = updated.scope === "project" || updated.overriddenByProject ? reloadCwd : undefined;
	return { ...updated, reload: await triggerReload(ctx, targetCwd) };
}

async function handleRemoveMcpServer(ctx: NshHostContext, rawIdOrInput: unknown, rawCwd: unknown) {
	const rec =
		rawIdOrInput && typeof rawIdOrInput === "object" && !Array.isArray(rawIdOrInput)
			? (rawIdOrInput as {
					id?: unknown;
					name?: unknown;
					scope?: unknown;
					cwd?: unknown;
					projectCwd?: unknown;
				})
			: undefined;
	const id = rec ? (rec.id ?? rec.name) : rawIdOrInput;
	const { crudScope, reloadCwd } = parseCrudScope(ctx, rec?.scope, rec?.cwd ?? rec?.projectCwd ?? rawCwd);
	const removed = await removeMcpServerStructured(ctx.agentDir, id, crudScope);
	return {
		ok: true,
		...removed,
		reload: await triggerReload(ctx, removed.scope === "project" ? reloadCwd : undefined),
	};
}

async function handleAuthorizeConnector(ctx: NshHostContext, idOrInput: unknown, rawCwd: unknown) {
	const rec =
		idOrInput && typeof idOrInput === "object" && !Array.isArray(idOrInput)
			? (idOrInput as { id?: unknown; name?: unknown; cwd?: unknown; projectCwd?: unknown })
			: undefined;
	const id = rec ? (rec.id ?? rec.name) : idOrInput;
	const cwdArg = rec?.cwd ?? rec?.projectCwd ?? rawCwd;
	const scope = mcpScope(ctx, cwdArg);
	const api = scopedApi(ctx, scope);
	try {
		await authorizeConnectorWithLoopback({
			id,
			authorize: api.authorize,
			openBrowser: async (url) => {
				await nativePrompt({ url });
			},
			manualPrompt: (signal) => nativePrompt({ message: "OAuth · 回调地址" }, signal),
		});
		return {
			ok: true,
			reload: await triggerReload(ctx, scope.projectTrusted && cwdArg ? scope.cwd : undefined),
		};
	} catch (err) {
		const sanitized = sanitizeMcpError(err, undefined, "Connector authorization incomplete");
		throw new NshHostError("AUTH_FAILED", sanitized.message);
	}
}

export function integrationSettings(ctx: NshHostContext): Record<string, RpcHandler> {
	const reload = (targetCwd?: string) => triggerReload(ctx, targetCwd);
	return {
		"settings.listIntegrations": async (rawCwd) => [
			...(await detectAcpIntegrations(ctx)),
			...hydrateMcp(mcpRows(ctx, mcpScope(ctx, rawCwd)), readUsageStatsSafe(ctx.agentDir)),
		],
		"settings.getMcpStatus": async (rawCwd) => readMcpStatus(ctx, mcpScope(ctx, rawCwd)),
		"settings.enableBuiltinMcp": async (rawCwd) => {
			const scope = mcpScope(ctx, rawCwd);
			ensureBuiltinMcpEnabled(ctx.agentDir, scope.projectTrusted ? scope.cwd : undefined);
			await reload(scope.projectTrusted && rawCwd ? scope.cwd : undefined);
			return readMcpStatus(ctx, scope);
		},
		"settings.addMcpServer": (rawInput, rawCwd) => handleAddMcpServer(ctx, rawInput, rawCwd),
		"settings.updateMcpServer": (rawName, rawPatch, rawCwd) =>
			handleUpdateMcpServer(ctx, rawName, rawPatch, rawCwd),
		"settings.removeMcpServer": (rawIdOrInput, rawCwd) => handleRemoveMcpServer(ctx, rawIdOrInput, rawCwd),
		"settings.toggleIntegration": async (id, enabled, rawCwd) => {
			if (typeof enabled !== "boolean") throw new NshHostError("INVALID_ARGS", "Expected boolean");
			if (typeof id === "string" && id.startsWith("acp:"))
				throw new NshHostError("UNSUPPORTED", "ACP integrations are detected only; nothing to switch");
			const scope = mcpScope(ctx, rawCwd);
			const entry = mcpSettings(ctx.agentDir, scope).toggle(id, enabled);
			const isProjectTarget = entry.scope === "project" || Boolean(entry.override);
			const reloadReceipt = await reload(isProjectTarget && rawCwd ? scope.cwd : undefined);
			const row = mcpRows(ctx, scope).find((r) => r.id === entry.name) ?? formatMcpEntry(entry);
			return { ...row, reload: reloadReceipt };
		},
		"settings.listMcpTools": (id, rawCwd) =>
			scopedApi(ctx, mcpScope(ctx, rawCwd))
				.tools(id)
				.catch((err) => {
					const sanitized = sanitizeMcpError(err, undefined, "Tool inventory unavailable. Check /mcp");
					throw new NshHostError("MCP_UNAVAILABLE", sanitized.message);
				}),
		"settings.listConnectors": (rawCwd) => scopedApi(ctx, mcpScope(ctx, rawCwd)).connectors(),
		"settings.authorizeConnector": (idOrInput, rawCwd) => handleAuthorizeConnector(ctx, idOrInput, rawCwd),
		...createMcpActionHandlers({
			list: (rawCwd) => scopedApi(ctx, mcpScope(ctx, rawCwd)).list(),
			tools: (name, rawCwd) => scopedApi(ctx, mcpScope(ctx, rawCwd)).tools(name),
			resolveCwd: (rawCwd) => (rawCwd ? mcpScope(ctx, rawCwd).cwd : undefined),
			reload,
		}),
		...connectorCatalogHandlers(ctx),
	};
}
