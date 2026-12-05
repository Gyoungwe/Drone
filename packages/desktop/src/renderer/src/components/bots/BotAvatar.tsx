import type { BotSource } from "@drone/shared";
import { type CSSProperties, useId } from "react";
import { subagentSourceBadge } from "../chat/subagent-avatar";
import { BOT_AVATAR_KINDS, type BotAvatarKind, INSECT_ART, INSECT_BACKGROUND } from "./insect-art";

/** 状态外圈：正在工作（蓝色呼吸）/ 在等你（琥珀）/ 没做成（红）。状态不画进图里。 */
export type BotRing = "none" | "working" | "waiting" | "failed";
/** 定稿尺寸：记忆页作者 24、名册 40、详情抬头 54、职责卡 132、自选预览 168。 */
export type BotAvatarSize = 24 | 40 | 54 | 132 | 168;

/** 定义里的 `avatar` 取值 → 形象；缺省或不认识时按名字稳定地取五种之一（scout 等）。 */
export function resolveBotAvatar(avatar: string | undefined, name: string): BotAvatarKind {
	if (avatar && (BOT_AVATAR_KINDS as readonly string[]).includes(avatar)) return avatar as BotAvatarKind;
	let hash = 5381;
	for (let i = 0; i < name.length; i++) {
		// oxlint-disable-next-line unicorn/prefer-math-trunc -- djb2 requires 32-bit integer wrap, not float truncation
		hash = ((hash << 5) + hash + name.charCodeAt(i)) | 0;
	}
	return BOT_AVATAR_KINDS[Math.abs(hash) % BOT_AVATAR_KINDS.length] ?? "bee";
}

/** React 的 useId 含 `:`/`«»` 等字符；只留字母数字，前缀仍保证同页唯一。 */
function instanceIds(raw: string) {
	const base = `bot-av-${raw.replaceAll(/[^a-zA-Z0-9]/g, "")}`;
	return { soft: `${base}-soft`, clip: `${base}-clip` };
}

/**
 * bot 形象：昆虫矢量图 + 状态外圈 + 来源角标（D 自带 / U 你建的 / P 项目里带的）。
 * 纯装饰（aria-hidden），名字由旁边的文字提供；每个实例的滤镜与裁切 id 各不相同。
 */
export function BotAvatar({
	kind,
	size = 40,
	ring = "none",
	source,
}: {
	kind: BotAvatarKind;
	size?: BotAvatarSize;
	ring?: BotRing;
	source?: BotSource;
}) {
	const ids = instanceIds(useId());
	const bg = INSECT_BACKGROUND[kind];
	return (
		<span
			className="bot-av"
			data-ring={ring}
			data-kind={kind}
			style={{ width: size, height: size }}
			aria-hidden="true"
			data-testid="bot-avatar"
		>
			<svg viewBox="0 0 128 128" width={size} height={size} focusable="false" aria-hidden="true">
				<defs>
					<filter id={ids.soft} x="-20%" y="-20%" width="140%" height="140%">
						<feGaussianBlur stdDeviation="5" />
					</filter>
				</defs>
				<rect
					className="bot-av-bg"
					width="128"
					height="128"
					style={{ "--bot-bg-light": bg.light, "--bot-bg-dark": bg.dark } as CSSProperties}
				/>
				{INSECT_ART[kind](ids)}
			</svg>
			{source && <span className="bot-av-badge">{subagentSourceBadge(source)}</span>}
		</span>
	);
}
