import { isAbsolute } from "node:path";
import {
	assertNoForbiddenKeys,
	HISTORY_FILE_RE,
	isDroneSafeMode,
	type UiOverrideScope,
	type UiOverridesGetParams,
	type UiOverridesResetParams,
	type UiOverridesRollbackParams,
	type UiOverridesSaveParams,
	type UiSafeModeStatus,
} from "@gyoungwe/drone-contracts";
import { createUiOverridesStore } from "../../ui-custom/ui-overrides-store";
import { sanitizeErrorMessage } from "../hardening";
import { type NshHostContext, NshHostError, type RpcHandler } from "../types";

const VALID_SCOPES = new Set<string>(["global", "project"]);
const ABS_PATH_RE =
	/(?:[A-Za-z]:[\\/]|\\\\[A-Za-z0-9._-]+[\\/]|\/(?:Users|home|var|tmp|private|etc|opt|Volumes|mnt|root)\/|~\/)[^\s"'`,;)]+/gu;

export function redactUiErrorPaths(message: string): string {
	return sanitizeErrorMessage(message).replaceAll(ABS_PATH_RE, "<path>");
}

export function asStrictRecord(raw: unknown, allowedKeys: readonly string[]): Record<string, unknown> {
	if (raw === undefined || raw === null) return {};
	if (typeof raw !== "object" || Array.isArray(raw)) {
		throw new NshHostError("INVALID_PARAMS", "Expected an object parameter");
	}
	try {
		assertNoForbiddenKeys(raw, "params");
	} catch (error) {
		mapUiError(error);
	}
	const allowed = new Set(allowedKeys);
	const record = raw as Record<string, unknown>;
	for (const key of Object.keys(record)) {
		if (!allowed.has(key)) {
			throw new NshHostError("INVALID_PARAMS", `Unexpected parameter: ${key}`);
		}
	}
	return record;
}

export function optionalCwd(raw: unknown): string | undefined {
	if (raw === undefined || raw === null || raw === "") return undefined;
	if (typeof raw !== "string" || raw.includes("\0") || !isAbsolute(raw)) {
		throw new NshHostError("INVALID_PARAMS", "cwd must be an absolute path string");
	}
	return raw;
}

export function requireScope(raw: unknown): UiOverrideScope {
	if (typeof raw !== "string" || !VALID_SCOPES.has(raw)) {
		throw new NshHostError("INVALID_PARAMS", "scope must be 'global' or 'project'");
	}
	return raw as UiOverrideScope;
}

export function mapUiError(error: unknown): never {
	if (error instanceof NshHostError) throw error;
	const rawMessage = error instanceof Error ? error.message : String(error);
	if (rawMessage.includes("PROJECT_UNTRUSTED")) {
		throw new NshHostError(
			"PROJECT_UNTRUSTED",
			"Project is not trusted; project-level UI overrides cannot be modified",
		);
	}
	if (rawMessage.includes("symlink rejected")) {
		throw new NshHostError("INVALID_PARAMS", "UI overrides storage symlink rejected");
	}
	if (rawMessage.includes("Invalid ui ") || rawMessage.includes("write mismatch")) {
		throw new NshHostError("INVALID_PARAMS", "UI storage integrity check failed");
	}
	if (rawMessage.includes("Unknown history snapshot")) {
		throw new NshHostError("INVALID_PARAMS", "Unknown history snapshot");
	}
	if (rawMessage.includes("Corrupted history snapshot")) {
		throw new NshHostError("INVALID_PARAMS", "Corrupted history snapshot");
	}
	const sanitized = redactUiErrorPaths(rawMessage);
	throw new NshHostError("INVALID_PARAMS", sanitized);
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
			const params = asStrictRecord(rawParams, ["cwd"]) as UiOverridesGetParams;
			return run(optionalCwd(params.cwd), (store) => store.get());
		},
		"uiOverrides.save": (rawParams) => {
			const params = asStrictRecord(rawParams, [
				"scope",
				"cwd",
				"data",
				"summary",
			]) as Partial<UiOverridesSaveParams>;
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
			const params = asStrictRecord(rawParams, ["scope", "cwd"]) as Partial<UiOverridesResetParams>;
			const scope = requireScope(params.scope);
			return run(optionalCwd(params.cwd), (store) => store.reset(scope));
		},
		"uiOverrides.rollback": (rawParams) => {
			const params = asStrictRecord(rawParams, [
				"scope",
				"cwd",
				"snapshotId",
			]) as Partial<UiOverridesRollbackParams>;
			const scope = requireScope(params.scope);
			if (typeof params.snapshotId !== "string" || !HISTORY_FILE_RE.test(params.snapshotId)) {
				throw new NshHostError("INVALID_PARAMS", "snapshotId must be a valid snapshot identifier");
			}
			return run(optionalCwd(params.cwd), (store) => store.rollback(scope, params.snapshotId as string));
		},
		"uiOverrides.safeModeStatus": (rawParams) => {
			asStrictRecord(rawParams, []);
			return resolveHostSafeModeStatus(ctx);
		},
	};
}
