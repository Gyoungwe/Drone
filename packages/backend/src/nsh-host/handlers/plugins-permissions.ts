import type {
	PluginsClearPermissionsInput,
	PluginsListPermissionsInput,
	PluginsRevokePermissionInput,
} from "@gyoungwe/drone-contracts/nsh-protocol";
import {
	clearPluginPermissions,
	listPluginPermissions,
	revokePluginPermission,
} from "../../plugins/permission-ownership";
import { type NshHostContext, NshHostError, type RpcHandler } from "../types";
import type { PluginHandlerDeps } from "./plugins";

const asObj = <T>(raw: unknown): T => (raw && typeof raw === "object" ? raw : {}) as T;

function requireString(value: unknown, field: string): string {
	if (typeof value !== "string" || !value.trim()) {
		throw new NshHostError("INVALID_ARGS", `${field} is required`);
	}
	return value.trim();
}

function requireExpectedMtime(value: unknown): number {
	if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
		throw new NshHostError("INVALID_ARGS", "expectedMtimeMs must be a non-negative number");
	}
	return value;
}

/** Factory for `PluginHandlerDeps["permissionResolver"]` consumed by `handlers/plugins.ts`. */
export function createPluginPermissionResolver(
	agentDir: string,
): NonNullable<PluginHandlerDeps["permissionResolver"]> {
	return {
		async resolve(pluginKey: string, installId?: string) {
			const res = listPluginPermissions(agentDir, { pluginKey, installId });
			return { mtimeMs: res.mtimeMs, rules: res.rules };
		},
	};
}

export function createPluginPermissionHandlers(ctx: NshHostContext): Record<string, RpcHandler> {
	return {
		"plugins.listPermissions": async (raw?: unknown) => {
			const input = asObj<PluginsListPermissionsInput>(raw);
			return listPluginPermissions(ctx.agentDir, {
				installId: input.installId,
				pluginKey: input.pluginKey,
			});
		},
		"plugins.revokePermission": async (raw: unknown) => {
			const input = asObj<PluginsRevokePermissionInput>(raw);
			const result = revokePluginPermission(ctx.agentDir, {
				installId: requireString(input.installId, "installId"),
				ruleId: requireString(input.ruleId, "ruleId"),
				expectedMtimeMs: requireExpectedMtime(input.expectedMtimeMs),
			});
			ctx.emitEvent({
				type: "plugins.changed",
				scope: "global",
				revision: Math.trunc(result.mtimeMs),
				installId: input.installId,
				status: "toggled",
			});
			return result;
		},
		"plugins.clearPermissions": async (raw: unknown) => {
			const input = asObj<PluginsClearPermissionsInput>(raw);
			const result = clearPluginPermissions(ctx.agentDir, {
				installId: requireString(input.installId, "installId"),
				expectedMtimeMs: requireExpectedMtime(input.expectedMtimeMs),
			});
			ctx.emitEvent({
				type: "plugins.changed",
				scope: "global",
				revision: Math.trunc(result.mtimeMs),
				installId: input.installId,
				status: "toggled",
			});
			return result;
		},
	};
}
