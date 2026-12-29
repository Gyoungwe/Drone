import { AsyncLocalStorage } from "node:async_hooks";
import { realpathSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import type { ExtensionContext, InlineExtension, ToolCallEvent } from "@earendil-works/pi-coding-agent";
import {
	CONFIRM_PERMISSION,
	EVALUATE_PERMISSION,
	type EvaluatePermission,
	evaluatedText,
	type McpToolPolicyMeta,
	type PermissionConfirm,
	type PermissionMode,
	type PermissionResult,
	resolveTrustTier,
	type TaintTrustTier,
} from "@gyoungwe/drone-contracts/permissions";

import type { BundledExtensionPackage } from "../extensions/bundled";
import { harnessRequests, respond } from "../session-engine/harness-requests";
import { type HostMcpLookupPi, resolveHostMcpToolMeta } from "./host-mcp-meta";
import { createFinalCheckExtension, registerHostedStart } from "./host-proof";

export { placeFinalPermissionCheckLast } from "./host-proof";
export type PermissionConfirmWithSignal = (
	...args: [...Parameters<PermissionConfirm>, signal?: AbortSignal]
) => Promise<boolean>;

export interface PermissionGateOptions {
	bundled?: readonly BundledExtensionPackage[];
	/** 会话项目根：路径工具解析后落在全部工作区根之外时，读写分离处置 */
	projectRoot?: string;
	/** 直接确认通道（携带元数据与可选 AbortSignal）；缺省回退 ctx.ui.select / ctx.ui.confirm */
	confirm?: PermissionConfirmWithSignal;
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

function createCheck(agentDir: string, options?: PermissionGateOptions, pi?: HostMcpLookupPi) {
	const projectRoot = options?.projectRoot ? resolve(options.projectRoot) : null;
	const activeSignal = new AsyncLocalStorage<AbortSignal | undefined>();
	const request = harnessRequests(
		() => options?.bundled ?? [],
		(bus) => {
			if (options?.confirm) {
				respond(bus, CONFIRM_PERMISSION, (args: Parameters<PermissionConfirm>) =>
					options.confirm?.(...args, activeSignal.getStore()),
				);
			}
		},
	);
	const check = (event: ToolCallEvent, ctx: ExtensionContext) => {
		const signal = ctx.signal;
		if (signal?.aborted) {
			return Promise.resolve({ block: true, reason: "Permission check aborted" });
		}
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
			mcpToolMeta: resolveHostMcpToolMeta(event.toolName, pi, options?.getMcpToolMeta),
		};
		return withDeadline(
			activeSignal.run(signal, () => request<PermissionResult>(EVALUATE_PERMISSION, data)),
			signal,
		).catch((error: unknown) => ({
			block: true,
			reason: `Permission check failed: ${String(error)}`,
		}));
	};
	return { check, dispose: request.dispose };
}

// Includes loading the isolated service and any interactive confirmation.
// Only log the fixed event topic and deadline. Never include tool arguments.
const timeoutMs = 120_000;
async function withDeadline(
	evaluation: Promise<PermissionResult>,
	signal?: AbortSignal,
): Promise<PermissionResult> {
	// Attach a fail-closed catch immediately so late rejections after abort/timeout never surface as unhandledRejection.
	const safeEvaluation = evaluation.catch((error: unknown) => ({
		block: true as const,
		reason: `Permission check failed: ${String(error)}`,
	}));
	if (signal?.aborted) return { block: true, reason: "Permission check aborted" };
	let timer: NodeJS.Timeout | undefined;
	let onAbort: (() => void) | undefined;
	const stop = new Promise<PermissionResult>((resolve) => {
		timer = setTimeout(() => {
			resolve({ block: true, reason: `Permission check timed out after ${timeoutMs} ms` });
			console.warn("permission_gate_timeout", { topic: EVALUATE_PERMISSION, timeoutMs });
		}, timeoutMs);
		timer.unref?.();
		if (signal) {
			onAbort = () => resolve({ block: true, reason: "Permission check aborted" });
			signal.addEventListener("abort", onAbort, { once: true });
		}
	});
	try {
		return await Promise.race([safeEvaluation, stop]);
	} finally {
		clearTimeout(timer);
		if (signal && onAbort) signal.removeEventListener("abort", onAbort);
	}
}
