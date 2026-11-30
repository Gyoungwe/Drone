import type { PermissionAnswer, PermissionRequest } from "@drone/shared";

/** bot 定义确认请求里给正文预览用的两样：定义文件路径与内容摘要（读不出时为 null，只是不显示正文）。 */
export interface BotConfirmTarget {
	path: string | null;
	digest: string | null;
}

const FILE_LINE = /^File: (.+)$/mu;
const DIGEST_LINE = /^Content SHA-256: ([0-9a-f]{64})$/mu;

/**
 * 认出 bot 定义确认：只认宿主填的 `kind: "bot-definition"`（backend `bots/dispatch.ts`；插件与扩展的 confirm
 * 不带类别，填不出这个值），不看标题文案。路径与摘要从宿主写的确认正文里读，只用于找正文预览。
 */
export function parseBotConfirmRequest(
	request: Pick<PermissionRequest, "kind" | "message">,
): BotConfirmTarget | null {
	if (request.kind !== "bot-definition") return null;
	return {
		path: FILE_LINE.exec(request.message)?.[1] ?? null,
		digest: DIGEST_LINE.exec(request.message)?.[1] ?? null,
	};
}

/**
 * 审批坞的键盘快捷键：Enter = 允许一次，T = 本次任务全部允许，A = 本项目总是允许，D = 允许此目录，Esc = 拒绝。
 * bot 定义确认只响应 Esc（拒绝）：窗口突然弹出时用户可能正在打字，必须点按钮（或 Tab 到按钮上再按键）。
 */
export function approvalShortcut(
	key: string,
	request: Pick<PermissionRequest, "suggestDir">,
	botConfirm: boolean,
): PermissionAnswer | null {
	if (key === "Escape") return "deny";
	if (botConfirm) return null;
	if (key === "Enter") return "allow";
	if (key === "a" || key === "A") return "allowAlways";
	if (key === "t" || key === "T") return "allowRun";
	if ((key === "d" || key === "D") && request.suggestDir) return "allowDir";
	return null;
}
