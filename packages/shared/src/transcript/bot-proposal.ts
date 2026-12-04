import { BOT_PROPOSAL_CUSTOM_TYPE, type BotProposalDetails } from "../host-api/bots";

/** 校验并提取 `pi-bots:proposal`（或 `bot_propose` 工具）的结构化提议详情。 */
export function parseBotProposalDetails(raw: unknown): BotProposalDetails | null {
	if (!raw || typeof raw !== "object") return null;
	const obj = raw as Record<string, unknown>;
	if (obj.v !== 1 || obj.kind !== "bot-proposal") return null;
	const draft = obj.draft as Record<string, unknown> | null | undefined;
	if (!draft || typeof draft !== "object") return null;
	if (typeof draft.id !== "string" || !draft.id || typeof draft.name !== "string" || !draft.name) return null;
	return obj as unknown as BotProposalDetails;
}

/** 识别 custom message（`customType === "pi-bots:proposal"`）并提取提议详情。 */
export function extractBotProposalMessage(
	raw: unknown,
): { proposal: BotProposalDetails; timestamp: number } | null {
	if (!raw || typeof raw !== "object") return null;
	const msg = raw as {
		role?: unknown;
		customType?: unknown;
		details?: unknown;
		data?: unknown;
		timestamp?: unknown;
	};
	if (msg.role !== "custom" || msg.customType !== BOT_PROPOSAL_CUSTOM_TYPE) return null;
	const proposal = parseBotProposalDetails(msg.details ?? msg.data);
	if (!proposal) return null;
	return { proposal, timestamp: typeof msg.timestamp === "number" ? msg.timestamp : Date.now() };
}

/** 将 `pi-bots:proposal` 或 `bot_propose` 提议追加到消息数组。 */
export function appendBotProposal(
	messages: readonly import("./types").UIMessage[],
	proposal: import("../host-api/bots").BotProposalDetails | null,
	id: string,
	timestamp = Date.now(),
): import("./types").UIMessage[] {
	return proposal ? [...messages, { kind: "botProposal", id, proposal, timestamp }] : [...messages];
}

/** 从工具结束事件中提取 `bot_propose` 提议详情。 */
export function extractToolProposal(
	toolName: string,
	isError: boolean,
	result: unknown,
): import("../host-api/bots").BotProposalDetails | null {
	if (toolName !== "bot_propose" || isError) return null;
	return parseBotProposalDetails((result as { details?: unknown } | null | undefined)?.details);
}
