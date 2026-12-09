import { DELIVER_TOOL, parseDeliveryArgs } from "@drone/shared";
import type { UIMessage } from "../../stores/transcript";

export interface TurnForkTarget {
	entryId?: string;
	matchText: string;
}

export interface TurnDisplayMeta {
	replies: Map<number, string>;
	artifactCounts: Map<number, number>;
	forkTargets: Map<number, TurnForkTarget>;
}

/** 按轮次提取最后一条助手正文、分叉定位信息与交付产物数（供 V2 助手头与底部状态行使用）。 */
export function deriveTurnDisplayMeta(messages: readonly UIMessage[]): TurnDisplayMeta {
	const replies = new Map<number, string>();
	const artifactCounts = new Map<number, number>();
	const forkTargets = new Map<number, TurnForkTarget>();
	let turnIndex = -1;
	for (const message of messages) {
		if (message.kind === "user") {
			turnIndex += 1;
			continue;
		}
		if (message.kind === "assistant" && turnIndex >= 0) {
			if (message.text) {
				replies.set(turnIndex, message.text);
				forkTargets.set(turnIndex, {
					entryId: message.entryId,
					matchText: message.sourceText ?? message.text,
				});
			}
			const delivered = message.tools
				.filter((tool) => tool.name === DELIVER_TOOL && tool.state === "done")
				.flatMap((tool) => parseDeliveryArgs(tool.args)).length;
			if (delivered > 0) artifactCounts.set(turnIndex, (artifactCounts.get(turnIndex) ?? 0) + delivered);
		}
	}
	return { replies, artifactCounts, forkTargets };
}
