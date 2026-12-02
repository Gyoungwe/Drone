import { InlineAskCard } from "../../components/chat/InlineAskCard";
import { ApprovalDock } from "../../components/session/ApprovalDock";
import { AskDialog } from "../../components/session/AskDialog";
import { TrustDialog } from "../../components/session/TrustDialog";
import { useConfirmRequests } from "../../hooks/use-confirm-requests";

/**
 * 安全底线积木：V2 能发起会话就必须能应答确认——审批坞（工具权限）、内联提问卡、
 * 问询抽屉、信任确认。与旧界面共用同一套订阅（useConfirmRequests）与组件语义。
 * 审批坞不带输入框（hideComposer），输入框由主页积木提供。
 */
export function ConfirmLayer({ sessionId }: { sessionId: string | null }) {
	const { inlineAsk, drawerAsks, trustRequests, respondAsk, respondTrust, askReceivedTime } =
		useConfirmRequests(sessionId);
	return (
		<>
			<div className="v2-confirm-dock" data-testid="v2-confirm-dock">
				{inlineAsk && (
					<div className="inline-ask-dock">
						<InlineAskCard
							key={inlineAsk.id}
							request={inlineAsk}
							receivedAt={askReceivedTime(inlineAsk.id)}
							onRespond={respondAsk}
						/>
					</div>
				)}
				<ApprovalDock sessionId={sessionId} hideComposer />
			</div>
			<AskDialog requests={drawerAsks} onRespond={respondAsk} />
			<TrustDialog requests={trustRequests} onRespond={respondTrust} />
		</>
	);
}
