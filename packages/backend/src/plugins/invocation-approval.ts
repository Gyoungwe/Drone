import type { PluginRuntimeOwner } from "./coordinator";
import type { PluginRuntimeBridgeOptions } from "./coordinator-options";
import { type PluginRuntimeSource, sameSource } from "./plugin-source";
import { modelSpendApproved } from "./policy-consent";
import type { PluginRuntimeInvocation } from "./runtime-invocation";
import type { PluginSessionCallerContext } from "./session-caller";

export interface InvocationApproval {
	readonly options: Pick<PluginRuntimeBridgeOptions, "approve" | "taskGrants" | "autoApproveEdits">;
	/** 这个插件当前登记的来源（任务授权只认它）。 */
	readonly current: PluginRuntimeSource | undefined;
	readonly source: PluginRuntimeSource;
	readonly owner: PluginRuntimeOwner;
	readonly session: PluginSessionCallerContext | undefined;
	readonly request: PluginRuntimeInvocation;
	readonly signal: AbortSignal;
	/** 调用方此刻是否仍然有权（每条放行路径最后都再核一次）。 */
	readonly permitted: () => boolean;
}

/**
 * 写操作的放行：授权写目录内的编辑（宿主开着「项目内编辑自动放行」时）、安装时批准过后台模型花费的
 * 模型调用、任务授权的一次性额度、当前任务授权，都不中时问用户。
 */
export async function approveInvocation(input: InvocationApproval): Promise<boolean> {
	const { options, source, session, request, permitted } = input;
	if (request.approval === "edit" && options.autoApproveEdits?.()) return permitted();
	if (request.approval === "spend" && modelSpendApproved(source)) return permitted();
	if (request.approval === "allowance" && session) {
		const allowance = (request.input as { allowance?: unknown } | undefined)?.allowance;
		if (
			typeof allowance === "string" &&
			options.taskGrants?.consumeAllowance(session.identity, source, allowance)
		)
			return permitted();
	}
	if (request.approval !== "always" && request.approval !== "edit" && session) {
		const grant = options.taskGrants?.current(session.identity);
		if (grant && sameSource(grant.source, source) && sameSource(source, input.current)) return permitted();
	}
	const approved = await options.approve(
		input.owner,
		source,
		request.operation,
		request.approvalDetail,
		input.signal,
		request.approvalReview,
	);
	return approved && permitted();
}
