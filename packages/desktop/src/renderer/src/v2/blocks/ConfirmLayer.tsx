import { createPortal } from "react-dom";
import { InlineAskCard } from "../../components/chat/InlineAskCard";
import { AskDialog } from "../../components/session/AskDialog";
import { TrustDialog } from "../../components/session/TrustDialog";
import { useConfirmRequests } from "../../hooks/use-confirm-requests";
import { useHostPromptBridge } from "../conversation/host-prompt";
import { useConfirmHost } from "../shell/WorkbenchShell";
import { PermissionCard } from "./PermissionCard";

/**
 * 安全底线积木：V2 能发起会话就必须能应答确认——审批坞（工具权限）、内联提问卡、
 * 问询抽屉、信任确认。与旧界面共用同一套订阅（useConfirmRequests）与组件语义。
 * 工具审批用 V2 自己的 PermissionCard（与旧审批坞共用 useApprovalDock），输入框由主页积木提供。
 */
export function ConfirmLayer({ sessionId }: { sessionId: string | null }) {
	const { inlineAsk, drawerAsks, trustRequests, respondAsk, respondTrust, askReceivedTime } =
		useConfirmRequests(sessionId);
	const confirmHost = useConfirmHost();
	// 系统授权对话框（插件任务授权）开关 → 会话页「等你定」
	useHostPromptBridge();
	const dock = (
		<div className="v2-confirm-dock" data-testid="v2-confirm-dock" data-floating="true">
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
			<PermissionCard sessionId={sessionId} />
		</div>
	);
	return (
		<>
			{confirmHost ? createPortal(dock, confirmHost) : dock}
			<AskDialog requests={drawerAsks} onRespond={respondAsk} />
			<TrustDialog requests={trustRequests} onRespond={respondTrust} />
		</>
	);
}
