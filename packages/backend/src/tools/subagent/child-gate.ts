import type { PermissionMode } from "@drone/shared";
import { childGateRoots } from "../../bots/dispatch";
import type { BotRunDeps } from "../../bots/run-tracker";
import type { ToolRiskReview } from "../../decisions/tool-risk";
import {
	makePermissionGateExtensions,
	type PermissionConfirm,
	type PermissionGateExtensions,
} from "../../permissions/extension";

/** Decision-model review of a child's rule-allowed calls, judged against its parent session. */
export type ChildRiskReview = (
	parentSessionId: string | undefined,
	toolName: string,
	input: Readonly<Record<string, unknown>>,
) => Promise<string | undefined>;

export interface ChildGateDeps extends BotRunDeps {
	/** Same review as the main session's gate; absent means the child gate behaves as before. */
	reviewChildRisk?: ChildRiskReview;
	/** The parent session's mode: full access switches the fixed irreversible-command list off for its children. */
	parentMode?: (parentSessionId: string) => PermissionMode;
}

/**
 * The parent's mode decides: full access never consults the model, as in the main session; a child
 * without a parent is judged as default. The child gate has no mode of its own, so its rules are unchanged.
 */
export function createChildRiskReview(
	review: ToolRiskReview,
	parentMode: (parentSessionId: string) => PermissionMode,
): ChildRiskReview {
	return async (parentSessionId, toolName, input) =>
		parentSessionId !== undefined && parentMode(parentSessionId) === "fullAccess"
			? undefined
			: review(toolName, input);
}

/**
 * Permission gate for a child session: the parent's rules plus the shared risk review. The fixed
 * irreversible list follows the parent's mode; a child without a parent (background work) is default.
 */
export function makeChildPermissionGate(
	deps: ChildGateDeps,
	agentDir: string,
	child: { readonly cwd: string; readonly parentSessionId?: string },
	confirm: PermissionConfirm,
): PermissionGateExtensions {
	const review = deps.reviewChildRisk;
	return makePermissionGateExtensions(agentDir, {
		projectRoot: child.cwd,
		confirm,
		...childGateRoots(deps.bots),
		irreversibleMode: () =>
			child.parentSessionId && deps.parentMode ? deps.parentMode(child.parentSessionId) : "default",
		...(review ? { reviewRisk: (toolName, input) => review(child.parentSessionId, toolName, input) } : {}),
	});
}
