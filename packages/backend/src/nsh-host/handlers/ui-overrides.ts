import {
	isDroneSafeMode,
	type UiOverrideScope,
	type UiOverridesGetParams,
	type UiOverridesResetParams,
	type UiOverridesRollbackParams,
	type UiOverridesSaveParams,
	type UiSafeModeStatus,
} from "@gyoungwe/drone-contracts";
import { createUiOverridesStore } from "../../ui-custom/ui-overrides-store";
import { type NshHostContext, NshHostError, type RpcHandler } from "../types";

const VALID_SCOPES = new Set<string>(["global", "project"]);

function asRecord(raw: unknown): Record<string, unknown> {
	if (raw === undefined || raw === null) return {};
	if (typeof raw !== "object" || Array.isArray(raw)) {
		throw new NshHostError("INVALID_PARAMS", "Expected an object parameter");
	}
	return raw as Record<string, unknown>;
}

function optionalCwd(raw: unknown): string | undefined {
	if (raw === undefined || raw === null || raw === "") return undefined;
	if (typeof raw !== "string") {
		throw new NshHostError("INVALID_PARAMS", "cwd must be a string");
	}
	return raw;
}

function requireScope(raw: unknown): UiOverrideScope {
	if (typeof raw !== "string" || !VALID_SCOPES.has(raw)) {
		throw new NshHostError("INVALID_PARAMS", "scope must be 'global' or 'project'");
	}
	return raw as UiOverrideScope;
}

function mapUiError(error: unknown): never {
	if (error instanceof NshHostError) throw error;
	const message = error instanceof Error ? error.message : String(error);
	if (message.includes("PROJECT_UNTRUSTED")) {
		throw new NshHostError(
			"PROJECT_UNTRUSTED",
			"Project is not trusted; project-level UI overrides cannot be modified",
		);
	}
	throw new NshHostError("INVALID_PARAMS", message);
}

export function resolveHostSafeModeStatus(
	ctx: Pick<NshHostContext, "safeMode" | "safeModeReason">,
): UiSafeModeStatus {
	if (ctx.safeMode === true) {
		return { active: true, reason: ctx.safeModeReason ?? "cli_flag" };
	}
	if (ctx.safeMode === false) {
		return { active: false, reason: "none" };
	}
	if (isDroneSafeMode()) {
		return { active: true, reason: "env_var" };
	}
	return { active: false, reason: "none" };
}

export function createUiOverridesHandlers(ctx: NshHostContext): Record<string, RpcHandler> {
	const run = <T>(
		cwd: string | undefined,
		fn: (store: ReturnType<typeof createUiOverridesStore>) => T,
	): T => {
		try {
			const safeMode = resolveHostSafeModeStatus(ctx).active;
			return fn(createUiOverridesStore(ctx.agentDir, { cwd, safeMode }));
		} catch (error) {
			mapUiError(error);
		}
	};

	return {
		"uiOverrides.get": (rawParams) => {
			const params = asRecord(rawParams) as UiOverridesGetParams;
			return run(optionalCwd(params.cwd), (store) => store.get());
		},
		"uiOverrides.save": (rawParams) => {
			const params = asRecord(rawParams) as Partial<UiOverridesSaveParams>;
			const scope = requireScope(params.scope);
			if (!params.data || typeof params.data !== "object" || Array.isArray(params.data)) {
				throw new NshHostError("INVALID_PARAMS", "data must be an object");
			}
			if (params.summary !== undefined && typeof params.summary !== "string") {
				throw new NshHostError("INVALID_PARAMS", "summary must be a string");
			}
			return run(optionalCwd(params.cwd), (store) => store.save(scope, params.data, params.summary));
		},
		"uiOverrides.reset": (rawParams) => {
			const params = asRecord(rawParams) as Partial<UiOverridesResetParams>;
			const scope = requireScope(params.scope);
			return run(optionalCwd(params.cwd), (store) => store.reset(scope));
		},
		"uiOverrides.rollback": (rawParams) => {
			const params = asRecord(rawParams) as Partial<UiOverridesRollbackParams>;
			const scope = requireScope(params.scope);
			if (typeof params.snapshotId !== "string" || !params.snapshotId.trim()) {
				throw new NshHostError("INVALID_PARAMS", "snapshotId must be a non-empty string");
			}
			return run(optionalCwd(params.cwd), (store) => store.rollback(scope, params.snapshotId as string));
		},
		"uiOverrides.safeModeStatus": () => resolveHostSafeModeStatus(ctx),
	};
}
