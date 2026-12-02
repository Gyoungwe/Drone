import { useT } from "../../i18n";
import { SubagentAvatar } from "../chat/SubagentAvatar";
import { Composer } from "../composer/Composer";
import { PromptCard, PromptDetailBox } from "../ui/PromptCard";
import { ApprovalActions } from "./ApprovalActions";
import { BotConfirmPreview } from "./BotConfirmPreview";
import { useApprovalDock } from "./use-approval-dock";

/**
 * 底部交换槽：权限审批面板与 Composer 同位互换（审批中 agent 阻塞，发消息无意义）。
 * 应答立即发给 backend（agent 尽快解锁），面板留退出动画时长；
 * 队列中下一个请求以 key 切换重放进入动画。状态与应答链见 useApprovalDock。
 */
export function ApprovalDock({
	sessionId,
	hideComposer,
}: {
	sessionId: string | null;
	hideComposer: boolean;
}) {
	const t = useT();
	const { shown, leaving, error, respond, botConfirm, sourceRun, queueCount, cardRef, flash, viewRun } =
		useApprovalDock(sessionId);

	if (!shown) {
		return hideComposer ? null : (
			// relative z-20：× 删除键 -top-1.5 伸出容器顶 → 落入消息区，须盖过 MessageList 的 z-10
			<div className="approval-composer-enter relative z-20">
				<Composer />
			</div>
		);
	}

	return (
		// z-20 同上：审批卡在下方时缩略图 × 同样会伸出容器顶
		<div className="relative z-20 shrink-0 px-4 pb-2">
			<div className="mx-auto max-w-[760px]">
				<PromptCard
					key={shown.id}
					cardRef={cardRef}
					tone="warn"
					role="dialog"
					ariaModal
					icon={<span className="text-warn">⚠</span>}
					title={shown.title}
					titleMono
					className={`${leaving ? "approval-exit" : "approval-enter"}${flash ? " sa-run-focus" : ""}`}
					headerRight={
						<>
							{sourceRun && (
								<span
									className="flex shrink-0 items-center gap-1 rounded-full border border-warn/40 bg-warn/5 px-2 py-0.5 text-xs text-warn"
									data-testid="approval-subagent-source"
								>
									<SubagentAvatar
										name={sourceRun.agent}
										source={sourceRun.source}
										size="sm"
										state="waiting"
									/>
									{t("permission.fromSubagent", { agent: sourceRun.agent })}
								</span>
							)}
							{queueCount > 0 && (
								<span className="shrink-0 text-[11px] tabular-nums text-ink-faint">
									{t("permission.queued", { count: queueCount })}
								</span>
							)}
						</>
					}
					error={error}
					footer={
						<ApprovalActions
							request={shown}
							botConfirm={!!botConfirm}
							onRespond={(answer) => void respond(answer)}
							onViewRun={viewRun}
						/>
					}
				>
					<PromptDetailBox>{shown.message}</PromptDetailBox>
					{botConfirm && sessionId && <BotConfirmPreview sessionId={sessionId} {...botConfirm} />}
				</PromptCard>
			</div>
		</div>
	);
}
