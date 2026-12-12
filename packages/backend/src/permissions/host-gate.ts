import { resolve } from "node:path";
import type { ExtensionContext, InlineExtension, ToolCallEvent } from "@earendil-works/pi-coding-agent";
import {
	CONFIRM_PERMISSION,
	EVALUATE_PERMISSION,
	type EvaluatePermission,
	evaluatedText,
	type PermissionConfirm,
	type PermissionMode,
	type PermissionResult,
} from "@gyoungwe/drone-contracts/permissions";

import type { BundledExtensionPackage } from "../extensions/bundled";
import { harnessRequests, respond } from "../session-engine/harness-requests";
import { attachHostPermissionStateResponder, createFinalCheckExtension } from "./host-proof";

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
			let boundSessionId: string | undefined;
			const detachHostState = attachHostPermissionStateResponder(
				pi.events,
				() => boundSessionId,
				(id) => {
					boundSessionId = id;
				},
			);
			pi.on("session_start", (_event, ctx) => {
				const id = ctx.sessionManager?.getSessionId();
				if (id) boundSessionId = id;
			});
			const { check, dispose } = createCheck(agentDir, options);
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
				boundSessionId = undefined;
				approvals.clear();
				dispose();
				detachHostState();
			});
		},
	};

	const finalCheck = createFinalCheckExtension(approvals, () => evaluate);
	return { gate, finalCheck };
}

function createCheck(agentDir: string, options?: PermissionGateOptions) {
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
		const data: EvaluatePermission<ToolCallEvent, ExtensionContext> = {
			agentDir,
			event,
			ctx,
			projectRoot,
			mode,
			manualProjectEdits: options?.manualProjectEdits?.() ?? false,
			irreversibleMode: options?.irreversibleMode?.() ?? mode,
			interactive: Boolean(options?.confirm),
		};
		return request<PermissionResult>(EVALUATE_PERMISSION, data).catch((error: unknown) => ({
			block: true,
			reason: `Permission check failed: ${String(error)}`,
		}));
	};
	return { check, dispose: request.dispose };
}
