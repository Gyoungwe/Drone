import type { SubagentPanelSource } from "@drone/shared";
import { useBotsStore } from "../../stores/bots";
import { BotAvatar, type BotAvatarSize, type BotRing, resolveBotAvatar } from "../bots/BotAvatar";
import type { SubagentAvatarSize, SubagentAvatarState } from "./subagent-avatar";

const SIZE_MAP: Record<SubagentAvatarSize, BotAvatarSize> = {
	sm: 24,
	md: 24,
	lg: 40,
};

function ringForState(state: SubagentAvatarState): BotRing {
	if (state === "running") return "working";
	if (state === "waiting" || state === "queued") return "waiting";
	if (state === "error") return "failed";
	return "none";
}

/**
 * 对话与面板内子智能体头像：统一渲染 V2 昆虫编队形象（BotAvatar），
 * 优先按名册配置的 avatar 字段映射，缺省时按名称稳定哈希到五种昆虫之一。
 */
export function SubagentAvatar({
	name,
	source,
	state = "idle",
	size = "md",
	className = "",
	title,
}: {
	name: string;
	source?: SubagentPanelSource;
	state?: SubagentAvatarState;
	size?: SubagentAvatarSize;
	className?: string;
	title?: string;
}) {
	const avatar = useBotsStore(
		(s) => s.rows.find((row) => row.bot.id === name || row.bot.name === name)?.bot.avatar,
	);
	const kind = resolveBotAvatar(avatar, name);
	return (
		<span
			className={className ? `inline-flex shrink-0 ${className}` : "inline-flex shrink-0"}
			data-state={state}
			data-testid="subagent-avatar"
			aria-hidden="true"
			title={title}
		>
			<BotAvatar kind={kind} size={SIZE_MAP[size]} ring={ringForState(state)} source={source} />
		</span>
	);
}
