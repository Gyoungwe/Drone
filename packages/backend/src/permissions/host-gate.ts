import { realpathSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import type { ExtensionContext, InlineExtension, ToolCallEvent } from "@earendil-works/pi-coding-agent";
import {
	CONFIRM_PERMISSION,
	EVALUATE_PERMISSION,
	type EvaluatePermission,
	evaluatedText,
	type McpToolAnnotations,
	type McpToolPolicyMeta,
	type PermissionConfirm,
	type PermissionMode,
	type PermissionResult,
	resolveTrustTier,
	type TaintTrustTier,
} from "@gyoungwe/drone-contracts/permissions";

import type { BundledExtensionPackage } from "../extensions/bundled";
import { harnessRequests, respond } from "../session-engine/harness-requests";
import { createFinalCheckExtension, registerHostedStart } from "./host-proof";

export { placeFinalPermissionCheckLast } from "./host-proof";
export interface PermissionGateOptions {
	bundled?: readonly BundledExtensionPackage[];
	/** 会话项目根：路径工具解析后落在全部工作区根之外时，读写分离处置 */
	projectRoot?: string;
	/** 直接确认通道（携带元数据）；缺省回退 ctx.ui.select(..., { blockedKind: "permission" }) / ctx.ui.confirm */
	confirm?: PermissionConfirm;
	/** 会话权限模式实时读取（每次 tool_call 调，切换即时生效）；缺省恒 default */
	getMode?: () => PermissionMode;
	/** 本会话关掉项目内编辑自动放行 */
	manualProjectEdits?: () => boolean;
	/** Mode that switches the fixed irreversible-command list off (fullAccess); defaults to getMode. */
	irreversibleMode?: () => PermissionMode;
	/** Optional taint state for the session; when tainted, mode-independent taint-guard enforces high-risk tool gates. */
	getTaint?: () =>
		| {
				tainted: boolean;
				trustTier?: TaintTrustTier;
				taintSources?: readonly string[];
				interactive?: boolean;
		  }
		| undefined;
	/** True when this permission gate protects a child/subagent session (forbids persistent harness mutations). */
	isChildSession?: boolean;
	/** Optional bioinformatics run-dir isolation context for mode-independent L1 path & bash isolation gating. */
	getRunDir?: () =>
		| {
				runDir?: string;
				protectedDataDirs?: readonly string[];
				isolationVerified?: boolean;
				interactive?: boolean;
		  }
		| undefined;
	/** Optional MCP tool metadata provider (annotations / requiresWriteApproval) for fail-closed grading. */
	getMcpToolMeta?: (toolName: string) => McpToolPolicyMeta | undefined;
}

export interface PermissionGateExtensions {
	gate: InlineExtension;
	finalCheck: InlineExtension;
}

/**
 * 门控与链尾复核：同一会话的两个扩展共用一份求值。
 * finalCheck 必须是最后加载的扩展（placeFinalPermissionCheckLast 保证）。
 */
export function makePermissionGateExtensions(
	agentDir: string,
	options?: PermissionGateOptions,
): PermissionGateExtensions {
	const approvals = new Map<string, { input: Record<string, unknown>; evaluated: string }>();
	let evaluate: ReturnType<typeof createCheck>["check"] | undefined;
	const gate: InlineExtension = {
		name: "permission-gate",
		factory: (pi) => {
			let detachHostState: (() => void) | undefined;
			pi.on("session_start", (_event, ctx) => {
				detachHostState?.();
				detachHostState = registerHostedStart(ctx);
			});
			const { check, dispose } = createCheck(agentDir, options, pi);
			evaluate = check;

			pi.on("tool_call", async (event, ctx) => {
				const result = await check(event, ctx);
				if (!result) {
					const input = (event.input ?? {}) as Record<string, unknown>;
					approvals.set(event.toolCallId, { input, evaluated: evaluatedText(event.toolName, input) });
				}
				return result;
			});
			pi.on("session_shutdown", () => {
				detachHostState?.();
				approvals.clear();
				dispose();
			});
		},
	};

	const finalCheck = createFinalCheckExtension(approvals, () => evaluate);
	return { gate, finalCheck };
}

function resolveLocalTarget(
	projectRoot: string | null,
	rawCwd: unknown,
): { projectRoot: string | null; cwd: string | undefined } {
	if (typeof rawCwd !== "string" || !rawCwd.trim() || !isAbsolute(rawCwd)) {
		return { projectRoot: null, cwd: undefined };
	}
	let canonicalCwd: string;
	try {
		canonicalCwd = realpathSync(resolve(rawCwd));
	} catch {
		return { projectRoot: null, cwd: undefined };
	}
	if (projectRoot) {
		try {
			const canonicalRoot = realpathSync(projectRoot);
			const rel = relative(canonicalRoot, canonicalCwd);
			if (!rel.startsWith("..") && !isAbsolute(rel)) return { projectRoot, cwd: canonicalCwd };
		} catch {
			// Fall back to isolated cwd when projectRoot cannot be resolved.
		}
	}
	return { projectRoot: null, cwd: canonicalCwd };
}

const TAINT_CONTEXT_PROP = "__droneTaintContext";
const RUN_DIR_CONTEXT_PROP = "__droneRunDirContext";
const CHILD_SESSION_CONTEXT_PROP = "__droneChildSession";

function withCtxOverrides(
	ctx: ExtensionContext,
	overrides: {
		cwd?: string;
		overrideCwd?: boolean;
		taintContext?: {
			tainted: boolean;
			trustTier?: TaintTrustTier;
			taintSources?: readonly string[];
			interactive: boolean;
		};
		isChildSession?: boolean;
		runDirContext?: {
			runDir?: string;
			protectedDataDirs?: readonly string[];
			isolationVerified?: boolean;
			interactive: boolean;
		};
	},
): ExtensionContext {
	return new Proxy(ctx, {
		get(target, prop) {
			if (overrides.overrideCwd && prop === "cwd") return overrides.cwd;
			if (overrides.taintContext && prop === TAINT_CONTEXT_PROP) return overrides.taintContext;
			if (overrides.isChildSession && prop === CHILD_SESSION_CONTEXT_PROP) return true;
			if (overrides.runDirContext && prop === RUN_DIR_CONTEXT_PROP) return overrides.runDirContext;
			const value = Reflect.get(target, prop, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}

function buildTaintContext(options: PermissionGateOptions | undefined, interactive: boolean) {
	const taint = options?.getTaint?.();
	if (!taint) return undefined;
	const trustTier = resolveTrustTier(taint);
	if (!taint.tainted && trustTier === "internal") return undefined;
	return {
		tainted: true,
		trustTier,
		...(taint.taintSources?.length ? { taintSources: taint.taintSources } : {}),
		interactive: taint.interactive !== undefined ? taint.interactive === true : interactive,
	};
}

function buildRunDirContext(options: PermissionGateOptions | undefined, interactive: boolean) {
	const runDir = options?.getRunDir?.();
	if (!runDir) return undefined;
	const trimmedRunDir = runDir.runDir?.trim();
	const protectedDataDirs = runDir.protectedDataDirs?.filter(
		(dir): dir is string => typeof dir === "string" && dir.trim().length > 0,
	);
	if (!trimmedRunDir && !protectedDataDirs?.length) return undefined;
	return {
		...(trimmedRunDir ? { runDir: trimmedRunDir } : {}),
		...(protectedDataDirs?.length ? { protectedDataDirs } : {}),
		...(runDir.isolationVerified !== undefined ? { isolationVerified: runDir.isolationVerified } : {}),
		interactive: runDir.interactive !== undefined ? runDir.interactive === true : interactive,
	};
}

function resolveHostMcpToolMeta(
	toolName: string,
	pi:
		| Pick<Parameters<Extract<InlineExtension, { factory: unknown }>["factory"]>[0], "getAllTools">
		| undefined,
	options?: PermissionGateOptions,
): McpToolPolicyMeta | undefined {
	const explicit = options?.getMcpToolMeta?.(toolName);
	let piAnnotations: McpToolAnnotations | undefined;
	let piServerName: string | undefined;
	if (pi && typeof pi.getAllTools === "function") {
		try {
			const tools = pi.getAllTools();
			const normalized = toolName.trim().toLowerCase();
			const match =
				tools.find((tool) => tool.name === toolName) ??
				tools.find((tool) => tool.name.trim().toLowerCase() === normalized);
			piAnnotations = match?.annotations;
			const ns = match?.namespace;
			piServerName =
				ns?.aliases?.[0]?.trim() ||
				(typeof ns?.name === "string" && ns.name.toLowerCase().startsWith("mcp__")
					? ns.name.slice(5).trim()
					: undefined);
		} catch {
			// Ignore runtime tool lookup failures; fail-closed policy handles missing annotations.
		}
	}
	const annotations = explicit?.annotations ?? piAnnotations;
	const serverName = explicit?.serverName ?? piServerName;
	const requiresWriteApproval = explicit?.requiresWriteApproval;
	if (!annotations && !serverName && requiresWriteApproval === undefined) return undefined;
	return {
		...(annotations ? { annotations } : {}),
		...(serverName ? { serverName } : {}),
		...(requiresWriteApproval !== undefined ? { requiresWriteApproval } : {}),
	};
}

function createCheck(
	agentDir: string,
	options?: PermissionGateOptions,
	pi?: Pick<Parameters<Extract<InlineExtension, { factory: unknown }>["factory"]>[0], "getAllTools">,
) {
	const projectRoot = options?.projectRoot ? resolve(options.projectRoot) : null;
	const request = harnessRequests(
		() => options?.bundled ?? [],
		(bus) => {
			if (options?.confirm)
				respond(bus, CONFIRM_PERMISSION, (args: Parameters<PermissionConfirm>) => options.confirm?.(...args));
		},
	);
	const check = (event: ToolCallEvent, ctx: ExtensionContext) => {
		const mode = options?.getMode?.() ?? "default";
		const input = (event.input && typeof event.input === "object" ? event.input : {}) as Record<
			string,
			unknown
		>;
		const local = event.toolName === "direct_job" && input.host === "local" && input.action === "submit";
		const target = local ? resolveLocalTarget(projectRoot, input.cwd) : { projectRoot, cwd: ctx.cwd };
		const interactive = Boolean(options?.confirm);
		const taintContext = buildTaintContext(options, interactive);
		const runDirContext = buildRunDirContext(options, interactive);
		const isChildSession = options?.isChildSession === true;
		const effectiveCtx =
			local || taintContext || runDirContext || isChildSession
				? withCtxOverrides(ctx, {
						overrideCwd: local,
						cwd: target.cwd,
						taintContext,
						isChildSession,
						runDirContext,
					})
				: ctx;
		const data: EvaluatePermission<ToolCallEvent, ExtensionContext> = {
			agentDir,
			event: local
				? {
						...event,
						toolName: "bash",
						input: { command: typeof input.command === "string" ? input.command : "" },
					}
				: event,
			ctx: effectiveCtx,
			projectRoot: target.projectRoot,
			mode,
			manualProjectEdits: options?.manualProjectEdits?.() ?? false,
			irreversibleMode: options?.irreversibleMode?.() ?? mode,
			interactive,
			mcpToolMeta: resolveHostMcpToolMeta(event.toolName, pi, options),
		};
		return withDeadline(request<PermissionResult>(EVALUATE_PERMISSION, data)).catch((error: unknown) => ({
			block: true,
			reason: `Permission check failed: ${String(error)}`,
		}));
	};
	return { check, dispose: request.dispose };
}

// Includes loading the isolated service and any interactive confirmation.
// Only log the fixed event topic and deadline. Never include tool arguments.
const timeoutMs = 120_000;
async function withDeadline(evaluation: Promise<PermissionResult>): Promise<PermissionResult> {
	let timer: NodeJS.Timeout | undefined;
	const deadline = new Promise<PermissionResult>((resolve) => {
		timer = setTimeout(() => {
			resolve({ block: true, reason: `Permission check timed out after ${timeoutMs} ms` });
			console.warn("permission_gate_timeout", { topic: EVALUATE_PERMISSION, timeoutMs });
		}, timeoutMs);
	});
	try {
		return await Promise.race([evaluation, deadline]);
	} finally {
		clearTimeout(timer);
	}
}
