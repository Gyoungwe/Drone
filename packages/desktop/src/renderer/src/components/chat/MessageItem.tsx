import type { TurnTiming } from "@drone/shared";
import { memo, useState } from "react";
import { useT } from "../../i18n";
import type { UIMessage } from "../../stores/transcript";
import { BotProposalCard } from "../../v2/conversation/BotProposalCard";
import { extractChainNodesFromRuns } from "../../v2/conversation/chain-trajectory";
import { SubagentRunsStrip } from "../../v2/conversation/SubagentRunPreview";
import { AssistantMessage } from "./AssistantMessage";
import { DeferredMediaImage } from "./DeferredMediaImage";
import { ErrorNote } from "./ErrorNote";
import { ImagePreviewOverlay } from "./ImagePreview";
import { CopyButton, ForkButton } from "./message-actions";
import { SystemMessage } from "./SystemMessage";
import { UserMessage } from "./UserMessage";

function ImageGalleryMessage({ images }: { images: Extract<UIMessage, { kind: "image" }>["images"] }) {
	const t = useT();
	const [previewIndex, setPreviewIndex] = useState<number | null>(null);
	const count = images.length;
	const sizeClass =
		count === 1
			? "max-h-36 max-w-48 object-contain"
			: count <= 3
				? "h-24 w-24 object-cover"
				: count <= 6
					? "h-20 w-20 object-cover"
					: "h-16 w-16 object-cover";
	return (
		<div className="msg-enter">
			<div className="flex flex-wrap gap-2">
				{images.map((image, index) => (
					<button
						// biome-ignore lint/suspicious/noArrayIndexKey: 图片列表不可变
						key={index}
						type="button"
						className="overflow-hidden rounded-xl border border-border"
						onClick={() => setPreviewIndex(index)}
					>
						<DeferredMediaImage image={image} alt={t("message.image")} className={sizeClass} />
					</button>
				))}
			</div>
			{previewIndex !== null && (
				<ImagePreviewOverlay
					images={images}
					initialIndex={previewIndex}
					onClose={() => setPreviewIndex(null)}
				/>
			)}
		</div>
	);
}

/** 判断 assistant 消息是否会渲染可见的 AssistantMessage（过滤纯 progress/route/contextRecall 空消息） */
export function isVisibleAssistantMessage(message: Extract<UIMessage, { kind: "assistant" }>): boolean {
	if (message.progress && !message.text) return false;
	if (
		(message.route || message.contextRecall) &&
		!message.text &&
		!message.thinking &&
		!message.tools.length
	) {
		return false;
	}
	return Boolean(message.text || message.thinking || message.tools.length);
}

/** 单条消息默认呈现：用户气泡 / 图片 / 子代理 / 错误 / 系统 / 助手正文。 */
export const MessageItem = memo(function MessageItem({
	message,
	streaming,
	metaInGroup,
	showHeader = true,
	showActions = true,
	showCopyAction = true,
	showForkAction = true,
	showRecallAction = true,
	disableErrorRecovery = false,
	sessionId = null,
	turnTiming,
	turnStepCount,
	turnArtifactCount,
}: {
	message: UIMessage;
	streaming?: boolean;
	/** 思考/工具已并入上方合并组，不再自行包裹（正文消息由 MessageList 调用） */
	metaInGroup?: boolean;
	/** 是否渲染助手头与运行汇总（每轮首个可见助手消息为 true，同轮后续续写为 false） */
	showHeader?: boolean;
	/** 是否渲染操作行：仅轮次最后一段正文为 true（中间自言自语不挂复制/fork，减少噪音） */
	showActions?: boolean;
	/** 是否渲染复制按钮（V2 轮末已提供「复制正文」时置为 false） */
	showCopyAction?: boolean;
	/** 是否渲染分叉按钮（V2 轮末已承接分叉动作时置为 false） */
	showForkAction?: boolean;
	/** 是否渲染用户消息撤回按钮（附属子会话主视图置为 false） */
	showRecallAction?: boolean;
	/** 禁用主会话专属恢复动作（retry/continue/compact） */
	disableErrorRecovery?: boolean;
	/** 当前会话（错误卡重试/压缩动作需要） */
	sessionId?: string | null;
	/** 轮次起止，由 MessageList 从真实 transcript 时间戳派生。 */
	turnTiming?: TurnTiming;
	/** 轮次内真实工具步数；工具可能被合并到正文前的 MetaGroup。 */
	turnStepCount?: number;
	/** 轮次内交付产物数。 */
	turnArtifactCount?: number;
}) {
	if (message.kind === "user") {
		return <UserMessage message={message} showRecallAction={showRecallAction} />;
	}

	if (message.kind === "image") {
		return <ImageGalleryMessage images={message.images} />;
	}

	if (message.kind === "subagent") {
		if (message.runs.length === 0) return null;
		return (
			<div className="msg-enter">
				<SubagentRunsStrip
					runs={message.runs}
					chain={extractChainNodesFromRuns(message.runs, [])}
					parentSessionId={sessionId}
				/>
			</div>
		);
	}

	if (message.kind === "botProposal") {
		return <BotProposalCard details={message.proposal} />;
	}

	if (message.kind === "error") {
		// 统一报错卡（v2 无边框悬浮卡片；旧大红底纯文本分支已被替换）
		return (
			<ErrorNote
				sessionId={sessionId}
				cardId={message.id}
				error={message.error}
				disableRecovery={disableErrorRecovery}
			/>
		);
	}

	if (message.kind === "system") {
		return <SystemMessage message={message} />;
	}
	if (!isVisibleAssistantMessage(message)) {
		return null;
	}
	return (
		<div className="group msg-enter">
			<AssistantMessage
				text={message.text}
				thinking={message.thinking}
				tools={message.tools}
				streaming={streaming}
				metaInGroup={metaInGroup}
				showHeader={showHeader}
				turnTiming={turnTiming}
				turnStepCount={turnStepCount}
				turnArtifactCount={turnArtifactCount}
			/>
			{/* 操作行（仅轮次最后一段正文）：复制正文（可选） + 从此处分叉（可选）；agent 回复结束后出现 */}
			{!streaming && message.text && showActions && (showCopyAction || showForkAction) && (
				<div className="mt-0.5 flex items-center gap-1">
					{showCopyAction && <CopyButton text={message.text} />}
					{showForkAction && (
						<ForkButton entryId={message.entryId} matchText={message.sourceText ?? message.text} />
					)}
				</div>
			)}
		</div>
	);
});
