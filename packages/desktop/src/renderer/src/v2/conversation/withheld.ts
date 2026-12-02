import { DELIVERY_UNVERIFIED_NOTICE, KNOWLEDGE_CHECK_FAILED_PREFIX } from "@drone/shared";
import type { UIMessage } from "../../stores/transcript";

/** 被宿主拦下正文的回复：交付核验未通过（插件来源未确认）/ 知识库检查未通过或未完成 */
export type WithheldKind = "delivery" | "knowledge";

/**
 * 认出宿主的兜底占位（正文从未到达界面），会话页据此换成说明卡，不显示英文 / 后端原句。
 * 只认宿主自己的固定文案，不猜测模型写的普通回复。
 */
export function withheldKind(message: UIMessage): WithheldKind | undefined {
	if (message.kind !== "assistant") return undefined;
	const text = message.text.trim();
	if (text === DELIVERY_UNVERIFIED_NOTICE) return "delivery";
	if (text.startsWith(KNOWLEDGE_CHECK_FAILED_PREFIX)) return "knowledge";
	return undefined;
}
