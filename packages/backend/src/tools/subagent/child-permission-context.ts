import type { PermissionMode } from "@drone/shared";
import { resolveTrustTier, type TaintTrustTier } from "@gyoungwe/drone-contracts/permissions";
import type { PermissionGateOptions } from "../../permissions/host-gate";

export interface ChildPermissionContext {
	readonly parentSessionId: string;
	readonly depth: number;
	readonly botName: string;
	readonly effectiveMode: PermissionMode;
	readonly getEffectiveMode?: () => PermissionMode;
	readonly taskSummary?: string;
	readonly tainted?: boolean;
	readonly trustTier?: TaintTrustTier;
	readonly taintSources?: readonly string[];
	readonly runDir?: string;
	readonly protectedDataDirs?: readonly string[];
	readonly isolationVerified?: boolean;
}

export function childPermissionMode(context: ChildPermissionContext): PermissionMode {
	try {
		return context.getEffectiveMode?.() ?? context.effectiveMode;
	} catch {
		// A stale parent mode lookup must downgrade the child rather than retain stale access.
		return "default";
	}
}

/** Session-local map shared by Pi event handlers; entries are removed with their child session. */
export class ChildPermissionContextRegistry {
	private readonly entries = new Map<string, ChildPermissionContext>();

	register(childSessionId: string, context: ChildPermissionContext): () => void {
		const registeredContext = {
			...context,
			depth: Number.isFinite(context.depth) ? Math.max(1, Math.floor(context.depth)) : 1,
		};
		this.entries.set(childSessionId, registeredContext);
		return () => {
			if (this.entries.get(childSessionId) === registeredContext) this.entries.delete(childSessionId);
		};
	}

	get(sessionId: string | undefined): ChildPermissionContext | undefined {
		return sessionId ? this.entries.get(sessionId) : undefined;
	}
}

/** Child permission can inherit full access only from a full-access, interactive parent at depth one. */
export function resolveChildPermissionMode(
	request: {
		permission: "ask" | "full";
		depth: number;
		parentHasUser: boolean;
		parentSessionId?: string;
	},
	parentMode?: (sessionId: string) => PermissionMode,
): PermissionMode {
	if (request.permission !== "full" || request.depth !== 1 || !request.parentHasUser) return "default";
	if (!request.parentSessionId || !parentMode) return "default";
	try {
		if (parentMode(request.parentSessionId) !== "fullAccess") return "default";
	} catch {
		return "default";
	}
	return "fullAccess";
}

export function createChildPermissionModeResolver(
	request: {
		permission: "ask" | "full";
		depth: number;
		parentHasUser: boolean;
		parentSessionId?: string;
	},
	parentMode?: (sessionId: string) => PermissionMode,
): () => PermissionMode {
	return () => resolveChildPermissionMode(request, parentMode);
}

/** Compress caller-provided task context before it is placed on a permission or ask card. */
export function summarizeChildTask(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const summary = value.replaceAll(/\s+/gu, " ").trim();
	if (!summary) return undefined;
	return summary.length <= 160 ? summary : `${summary.slice(0, 157).trimEnd()}…`;
}

export interface ChildPermissionGateRequest {
	readonly parentHasUser: boolean;
	readonly tainted?: boolean;
	readonly trustTier?: TaintTrustTier;
	readonly taintSources?: readonly string[];
	readonly runDir?: string;
	readonly protectedDataDirs?: readonly string[];
	readonly isolationVerified?: boolean;
}

export interface ChildPermissionGateHostOptions {
	readonly bundled?: PermissionGateOptions["bundled"];
	readonly projectRoot: string;
	readonly confirm?: PermissionGateOptions["confirm"];
	readonly getEffectiveMode: () => PermissionMode;
}

/** Assemble host permission-gate options for a child session, including taint and L1 run-dir guards. */
export function buildChildPermissionGateOptions(
	req: ChildPermissionGateRequest,
	host: ChildPermissionGateHostOptions,
): PermissionGateOptions {
	const interactive = req.parentHasUser === true && Boolean(host.confirm);
	const trimmedRunDir = req.runDir?.trim();
	const protectedDataDirs = req.protectedDataDirs?.filter(
		(dir): dir is string => typeof dir === "string" && dir.trim().length > 0,
	);
	const hasRunDirGuard = Boolean(trimmedRunDir || protectedDataDirs?.length);
	const trustTier = resolveTrustTier(req);
	const isTainted = req.tainted === true || trustTier !== "internal";
	return {
		bundled: host.bundled,
		projectRoot: host.projectRoot,
		confirm: host.confirm,
		getMode: host.getEffectiveMode,
		irreversibleMode: host.getEffectiveMode,
		isChildSession: true,
		...(isTainted
			? {
					getTaint: () => ({
						tainted: true,
						trustTier,
						interactive,
						...(req.taintSources?.length ? { taintSources: req.taintSources } : {}),
					}),
				}
			: {}),
		...(hasRunDirGuard
			? {
					getRunDir: () => ({
						...(trimmedRunDir ? { runDir: trimmedRunDir } : {}),
						...(protectedDataDirs?.length ? { protectedDataDirs } : {}),
						...(req.isolationVerified !== undefined ? { isolationVerified: req.isolationVerified } : {}),
						interactive,
					}),
				}
			: {}),
	};
}
