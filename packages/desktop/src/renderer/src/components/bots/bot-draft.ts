import type {
	BotDetail,
	BotDraft,
	BotMemoryLayer,
	BotScheduleEntry,
	SubagentThinkingLevel,
} from "@drone/shared";
import { resolveBotAvatar } from "./BotAvatar";
import { cleanSchedule } from "./BotScheduleEditor";
import type { BotAvatarKind } from "./insect-art";

/** 表单状态。`model`、`thinking` 是按名字存的模型 / 思考强度偏好（"" = 不覆盖），不写进定义文件。 */
export interface BotFormState {
	name: string;
	description: string;
	prompt: string;
	tools: string[];
	avatar: BotAvatarKind;
	memory: BotMemoryLayer | "";
	schedule: BotScheduleEntry[];
	model: string;
	thinking: SubagentThinkingLevel | "";
}

export const EMPTY_BOT_FORM: BotFormState = {
	name: "",
	description: "",
	prompt: "",
	tools: ["read", "grep", "find", "ls", "set_status", "contact_supervisor"],
	avatar: "bee",
	memory: "project",
	schedule: [],
	model: "",
	thinking: "",
};

export function formFromDetail(
	detail: BotDetail,
	prefs: { model?: string; thinking?: SubagentThinkingLevel },
): BotFormState {
	return {
		name: detail.name,
		description: detail.description,
		prompt: detail.prompt,
		tools: [...detail.tools],
		avatar: resolveBotAvatar(detail.avatar, detail.name),
		memory: detail.memory ?? "",
		schedule: detail.schedule.map((entry) => ({ ...entry })),
		model: prefs.model ?? "",
		thinking: prefs.thinking ?? "",
	};
}

/**
 * 表单 → 保存草稿。修改时带上原编号（没有编号的旧文件也带上名册给的编号，保存时写回文件）；
 * 定义文件里原有的 `model`、工作方案、启用 / 记忆开放 / 执行权限 / MCP 与技能白名单原样保留，模型选择另写模型偏好。
 */
export function draftFromForm(form: BotFormState, base: BotDetail | null): BotDraft {
	return {
		...(base ? { id: base.id } : {}),
		name: form.name.trim(),
		description: form.description.trim(),
		prompt: form.prompt,
		tools: form.tools,
		...(base?.model ? { model: base.model } : {}),
		...(form.memory ? { memory: form.memory } : {}),
		schedule: form.schedule.map(cleanSchedule),
		...(base?.playbooks.length ? { playbooks: base.playbooks } : {}),
		avatar: form.avatar,
		// 旧表单不编辑启用 / 记忆开放 / 执行权限：修改时原样带回，不被冲回默认值
		...(base ? { enabled: base.enabled, memoryAccess: base.memoryAccess, permission: base.permission } : {}),
		// MCP / 技能 / 插件白名单旧表单也不编辑：有就原样带回（缺省不写）
		...(base?.mcpServers ? { mcpServers: base.mcpServers } : {}),
		...(base?.skills ? { skills: base.skills } : {}),
		...(base?.extensions ? { extensions: base.extensions } : {}),
	};
}
