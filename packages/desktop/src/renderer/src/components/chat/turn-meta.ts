import { DELIVER_TOOL, parseDeliveryArgs } from "@drone/shared";
import type { UIMessage } from "../../stores/transcript";

export interface TurnDisplayMeta {
	replies: Map<number, string>;
	artifactCounts: Map<number, number>;
}

/** 按轮次提取最后一条助手正文与交付产物数（供 V2 助手头与底部状态行使用）。 */
export function deriveTurnDisplayMeta(messages: readonly UIMessage[]): TurnDisplayMeta {
	const replies = new Map<number, string>();
	const artifactCounts = new Map<number, number>();
	let turnIndex = -1;
	for (const message of messages) {
		if (message.kind === "user") {
			turnIndex += 1;
			continue;
		}
		if (message.kind === "assistant" && turnIndex >= 0) {
			if (message.text) replies.set(turnIndex, message.text);
			const delivered = message.tools
				.filter((tool) => tool.name === DELIVER_TOOL && tool.state === "done")
				.flatMap((tool) => parseDeliveryArgs(tool.args)).length;
			if (delivered > 0) artifactCounts.set(turnIndex, (artifactCounts.get(turnIndex) ?? 0) + delivered);
		}
	}
	return { replies, artifactCounts };
}
