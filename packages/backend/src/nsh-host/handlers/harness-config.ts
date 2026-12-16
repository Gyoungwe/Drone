import {
	HARNESS_CONFIG,
	type HarnessConfigGetParams,
	type HarnessConfigQuery,
	type HarnessConfigResetParams,
	type HarnessConfigRollbackParams,
	type HarnessConfigSaveParams,
	type HarnessConfigSnapshot,
	type HarnessOverridePayload,
	type HarnessScope,
	type HarnessSection,
} from "@gyoungwe/drone-contracts";
import { readBundledExtensions } from "../../extensions/bundled";
import { harnessRequests } from "../../session-engine/harness-requests";
import { type NshHostContext, NshHostError, type RpcHandler } from "../types";

const VALID_SCOPES = new Set<string>(["global", "project"]);
const VALID_RESET_SCOPES = new Set<string>(["global", "project", "all"]);
const VALID_SECTIONS = new Set<string>([
	"promptFragments",
	"domainAliases",
	"deliveryStyle",
	"evaporation",
	"all",
]);

function asRecord(raw: unknown): Record<string, unknown> {
	if (raw === undefined || raw === null) return {};
	if (typeof raw !== "object" || Array.isArray(raw)) {
		throw new NshHostError("INVALID_PARAMS", "Expected an object parameter");
	}
	return raw as Record<string, unknown>;
}

function optionalProjectCwd(raw: unknown): string | undefined {
	if (raw === undefined || raw === null || raw === "") return undefined;
	if (typeof raw !== "string") {
		throw new NshHostError("INVALID_PARAMS", "projectCwd must be a string");
	}
	return raw;
}

function mapHarnessError(error: unknown): never {
	if (error instanceof NshHostError) throw error;
	const message = error instanceof Error ? error.message : String(error);
	if (message.includes("PROJECT_UNTRUSTED")) {
		throw new NshHostError(
			"PROJECT_UNTRUSTED",
			"Project is not trusted; project-level harness configuration cannot be modified",
		);
	}
	throw new NshHostError("INVALID_PARAMS", message);
}

export function createHarnessConfigHandlers(ctx: NshHostContext): Record<string, RpcHandler> {
	const bundled = ctx.extensionRoots?.length
		? () => readBundledExtensions(ctx.extensionRoots ?? [])
		: undefined;
	const request = harnessRequests(bundled, () => undefined);
	ctx.onClose?.(() => request.dispose());

	const dispatch = async (query: HarnessConfigQuery): Promise<HarnessConfigSnapshot> => {
		try {
			return await request<HarnessConfigSnapshot>(HARNESS_CONFIG, query);
		} catch (error) {
			mapHarnessError(error);
		}
	};

	return {
		"harnessConfig.get": async (rawParams) => {
			const params = asRecord(rawParams) as HarnessConfigGetParams;
			return dispatch({
				agentDir: ctx.agentDir,
				projectCwd: optionalProjectCwd(params.projectCwd),
				op: "get",
			});
		},
		"harnessConfig.save": async (rawParams) => {
			const params = asRecord(rawParams) as Partial<HarnessConfigSaveParams>;
			if (typeof params.scope !== "string" || !VALID_SCOPES.has(params.scope)) {
				throw new NshHostError("INVALID_PARAMS", "scope must be 'global' or 'project'");
			}
			if (!params.override || typeof params.override !== "object" || Array.isArray(params.override)) {
				throw new NshHostError("INVALID_PARAMS", "override must be an object");
			}
			if (params.summary !== undefined && typeof params.summary !== "string") {
				throw new NshHostError("INVALID_PARAMS", "summary must be a string");
			}
			return dispatch({
				agentDir: ctx.agentDir,
				projectCwd: optionalProjectCwd(params.projectCwd),
				op: "save",
				scope: params.scope as HarnessScope,
				override: params.override as HarnessOverridePayload,
				summary: params.summary,
			});
		},
		"harnessConfig.reset": async (rawParams) => {
			const params = asRecord(rawParams) as Partial<HarnessConfigResetParams>;
			if (typeof params.scope !== "string" || !VALID_RESET_SCOPES.has(params.scope)) {
				throw new NshHostError("INVALID_PARAMS", "scope must be 'global', 'project', or 'all'");
			}
			if (
				params.section !== undefined &&
				(typeof params.section !== "string" || !VALID_SECTIONS.has(params.section))
			) {
				throw new NshHostError("INVALID_PARAMS", "Invalid harness reset section");
			}
			return dispatch({
				agentDir: ctx.agentDir,
				projectCwd: optionalProjectCwd(params.projectCwd),
				op: "reset",
				scope: params.scope as HarnessScope | "all",
				section: (params.section as HarnessSection | "all" | undefined) ?? "all",
			});
		},
		"harnessConfig.rollback": async (rawParams) => {
			const params = asRecord(rawParams) as Partial<HarnessConfigRollbackParams>;
			if (typeof params.scope !== "string" || !VALID_SCOPES.has(params.scope)) {
				throw new NshHostError("INVALID_PARAMS", "scope must be 'global' or 'project'");
			}
			if (typeof params.historyId !== "string" || !params.historyId.trim()) {
				throw new NshHostError("INVALID_PARAMS", "historyId must be a non-empty string");
			}
			return dispatch({
				agentDir: ctx.agentDir,
				projectCwd: optionalProjectCwd(params.projectCwd),
				op: "rollback",
				scope: params.scope as HarnessScope,
				historyId: params.historyId,
			});
		},
	};
}
