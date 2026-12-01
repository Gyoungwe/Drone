import type { PluginRuntimeOwner } from "./coordinator";
import type { PluginRuntimeBridgeOptions } from "./coordinator-options";
import { type PluginRuntimeSource, sameSource } from "./plugin-source";
import type { PluginRuntimeInvocation } from "./runtime-invocation";
import type { PluginSessionCallerContext } from "./session-caller";

export interface InvocationApproval {
	readonly options: Pick<PluginRuntimeBridgeOptions, "approve" | "taskGrants" | "eventAllowances">;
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
 * 写操作的放行：任务授权的一次性额度、当前任务授权、本会话已允许的原生事件，都不中时问用户。
 * 用户选「本会话允许」只对宿主标记的原生事件询问生效，记进 `eventAllowances`；「拒绝」不记。
 */
export async function approveInvocation(input: InvocationApproval): Promise<boolean> {
	const { options, source, session, request, permitted } = input;
	if (request.approval === "allowance" && session) {
		const allowance = (request.input as { allowance?: unknown } | undefined)?.allowance;
		if (
			typeof allowance === "string" &&
			options.taskGrants?.consumeAllowance(session.identity, source, allowance)
		)
			return permitted();
	}
	if (request.approval !== "always" && session) {
		const grant = options.taskGrants?.current(session.identity);
		if (grant && sameSource(grant.source, source) && sameSource(source, input.current)) return permitted();
	}
	const nativeOp =
		request.nativeEvent && request.operation === `native:event:${request.nativeEvent}`
			? request.operation
			: undefined;
	if (session && nativeOp && options.eventAllowances?.covers(session, source, nativeOp)) return permitted();
	const answer = await options.approve(
		input.owner,
		source,
		request.operation,
		request.approvalDetail,
		input.signal,
		request.approvalReview,
	);
	if (answer === false || !permitted()) return false;
	if (answer === "session" && session && nativeOp) options.eventAllowances?.allow(session, source, nativeOp);
	return true;
}
