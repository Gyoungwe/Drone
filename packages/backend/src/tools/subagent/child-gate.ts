import type { PermissionMode } from "@drone/shared";
import { botPermission } from "../../bots/definition";
import { childGateRoots } from "../../bots/dispatch";
import type { BotRunDeps } from "../../bots/run-tracker";
import type { ToolRiskReview } from "../../decisions/tool-risk";
import { createLogger } from "../../log";
import {
	makePermissionGateExtensions,
	type PermissionConfirm,
	type PermissionGateExtensions,
} from "../../permissions/extension";
import type { SubagentDefinition } from "./agents";

const log = createLogger("child-gate");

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
 * bot 定义里 `permission: full`：这个 bot 子会话的常规工具确认自动通过（记日志，不弹窗）。
 * 照样交给用户的：不可逆命令与只记本会话的请求（sessionOnly）、必须当场回答的（explicit）、
 * bot 定义确认（kind bot-definition），以及直写记忆文件（另走 memoryWriteConfirm）。
 * 只用于子会话；主会话从不读主 bot 的 permission。
 */
export function botPermissionConfirm(
	agent: Pick<SubagentDefinition, "name" | "bot"> | undefined,
	confirm: PermissionConfirm,
): PermissionConfirm {
	if (!agent?.bot || agent.bot.main || botPermission(agent.bot) !== "full") return confirm;
	const bot = agent.bot;
	return async (title, message, meta) => {
		if (!meta || meta.sessionOnly || meta.explicit || meta.kind === "bot-definition")
			return confirm(title, message, meta);
		log.info("bot full permission: auto-allowed", {
			botId: bot.id,
			agent: agent.name,
			title,
			kind: meta.kind,
		});
		return true;
	};
}

/**
 * Permission gate for a child session: the parent's rules plus the shared risk review. The fixed
 * irreversible list follows the parent's mode; a child without a parent (background work) is default.
 */
export function makeChildPermissionGate(
	deps: ChildGateDeps,
	agentDir: string,
	child: {
		readonly cwd: string;
		readonly parentSessionId?: string;
		readonly agent?: Pick<SubagentDefinition, "name" | "bot">;
	},
	confirm: PermissionConfirm,
): PermissionGateExtensions {
	const review = deps.reviewChildRisk;
	return makePermissionGateExtensions(agentDir, {
		projectRoot: child.cwd,
		confirm: botPermissionConfirm(child.agent, confirm),
		memoryWriteConfirm: confirm,
		...childGateRoots(deps.bots),
		irreversibleMode: () =>
			child.parentSessionId && deps.parentMode ? deps.parentMode(child.parentSessionId) : "default",
		...(review ? { reviewRisk: (toolName, input) => review(child.parentSessionId, toolName, input) } : {}),
	});
}
