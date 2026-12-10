import type { PermissionRequest } from "@drone/shared";

/** 权限卡的动作类别（决定标题文案）：已知工具各有说法，其余按请求 kind 归类。 */
export type PermissionAction = "bash" | "read" | "write" | "edit" | "path" | "other";

export interface PermissionView {
	action: PermissionAction;
	/** 子智能体派发时标题带的 `[名字] ` 前缀 */
	agent?: string;
	/** Child task summary supplied as structured request metadata. */
	taskSummary?: string;
	/** 非「工具: 规则」格式的请求（插件 / Bot / 交接）：标题本身就是一句话，直接作卡片标题 */
	heading?: string;
	/** 要确认的对象：完整命令 / 路径；非工具请求为空 */
	subject: string;
	/** 「本项目总是允许」会记住的规则（与 subject 不同时才给，比如 `bash: cd*`） */
	rule?: string;
	/** 其余说明（不可逆提示、插件自带说明），按弹层 Markdown 渲染 */
	notes: string;
}

const ACTIONS: Record<string, PermissionAction> = {
	bash: "bash",
	read: "read",
	write: "write",
	edit: "edit",
};

/**
 * 把后端的审批请求拆成可读结构。后端约定（permissions/extension.ts）：
 * 标题 = 记忆规则键（`[agent] ` + `工具: 模式`），
 * 正文 = 不可逆提示 / 实际命令，用空行分段，最后一段是实际命令或路径。
 */
export function toPermissionView(request: PermissionRequest): PermissionView {
	let title = request.title.trim();
	const sourceBotName = request.source?.botName;
	const sourcePrefix = sourceBotName ? `[${sourceBotName}] ` : undefined;
	const hasSourcePrefix = sourcePrefix ? title.startsWith(sourcePrefix) : false;
	if (hasSourcePrefix && sourcePrefix) title = title.slice(sourcePrefix.length);

	const toolMatch = /^([A-Za-z_][\w.-]*):\s*([\s\S]+)$/.exec(title);
	const paragraphs = request.message
		.split(/\n\s*\n/)
		.map((p) => p.trim())
		.filter(Boolean);
	if (!toolMatch) {
		return {
			action: request.kind === "path" ? "path" : "other",
			agent: request.source?.botName,
			taskSummary: request.source?.taskSummary,
			heading: title,
			subject: "",
			notes: paragraphs.join("\n\n"),
		};
	}
	const [, tool = "", pattern = ""] = toolMatch;
	const action = ACTIONS[tool] ?? (request.kind === "path" ? "path" : "other");
	// 最后一段是实际命令 / 路径；只有一段且与模式相同时同样当作对象
	const subject = paragraphs.length > 0 ? (paragraphs.at(-1) ?? pattern) : pattern;
	const notes = paragraphs.slice(0, -1).join("\n\n");
	return {
		action,
		agent: request.source?.botName,
		taskSummary: request.source?.taskSummary,
		subject,
		rule: subject === pattern ? undefined : `${tool}: ${pattern}`,
		notes,
	};
}
