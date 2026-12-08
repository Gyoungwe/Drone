import type { PendingQueueItem } from "@drone/shared";
import { useT } from "../../i18n";
import { MetaTag, StatusChip } from "../primitives";
import "./pending-queue.css";

export interface SteeringBubbleProps {
	items: readonly PendingQueueItem[];
}

/**
 * 运行中 steer 高光「引导中」气泡：挂在 ConversationBlock 消息流与输入框之间，
 * 展示已提升为 steer 尚未进入模型上下文的消息（不计入新用户轮次），进入上下文后原位消退转正。
 */
export function SteeringBubble({ items }: SteeringBubbleProps) {
	const t = useT();
	const steeringItems = items.filter((item) => item.kind === "steer");
	if (steeringItems.length === 0) return null;

	return (
		<aside className="v2-steer-bubble" role="status" aria-live="polite" data-testid="steering-bubble">
			<div className="v2-steer-bubble-head">
				<StatusChip tone="working">{t("composer.queueSteeringBubble")}</StatusChip>
			</div>
			<ul className="v2-steer-bubble-items">
				{steeringItems.map((item) => (
					<li key={item.id} className="v2-steer-bubble-item" data-item-id={item.id}>
						<span>{item.text}</span>
						{item.attachmentCount && item.attachmentCount > 0 ? (
							<MetaTag>{t("composer.queueAttachments", { count: item.attachmentCount })}</MetaTag>
						) : null}
					</li>
				))}
			</ul>
		</aside>
	);
}
