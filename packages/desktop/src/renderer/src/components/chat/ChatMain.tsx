import { CatchUpCard } from "../catchup/CatchUpCard";
import { EmptyState } from "./EmptyState";
import { MessageList } from "./MessageList";

/** 聊天主区：顶部有新事时放晨间简报，下面是空态或消息流。 */
export function ChatMain({ showEmpty }: { showEmpty: boolean }) {
	return (
		<div className="flex h-full min-h-0 flex-col">
			<CatchUpCard />
			<div className="min-h-0 flex-1">{showEmpty ? <EmptyState /> : <MessageList />}</div>
		</div>
	);
}
