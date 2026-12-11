import {
	type ChatRow,
	DELIVER_TOOL,
	type DeliveredFile,
	parseDeliveryArgs,
	type RunInspectorTurn,
	type TurnTiming,
	type UsageDisplayTotal,
} from "@drone/shared";
import type { UIMessage } from "../../stores/transcript";
import { extractChainNodesFromRuns } from "../../v2/conversation/chain-trajectory";
import { SubagentRunsStrip } from "../../v2/conversation/SubagentRunPreview";
import { isVisibleAssistantMessage, MessageItem } from "./MessageItem";
import { MetaGroup } from "./MetaGroup";
import type { TurnDisplayMeta } from "./turn-meta";

export interface MessageRowRenderContext {
	activeSessionId: string | null;
	showCopyAction: boolean;
	showForkAction: boolean;
	showRecallAction?: boolean;
	disableErrorRecovery?: boolean;
	turnUsages: readonly (UsageDisplayTotal | undefined)[];
	turnInspectors: readonly (RunInspectorTurn | undefined)[];
	turnTimings: readonly TurnTiming[];
	turnTimingByMessageId: ReadonlyMap<string, TurnTiming>;
	turnMetaByIndex: TurnDisplayMeta;
	/** 每轮首个可见 assistant 行的 key 集合；缺省时回退为每条都展示助手头 */
	firstAssistantRowKeys?: ReadonlySet<string>;
	renderMessage?: (message: UIMessage) => React.ReactNode | undefined;
	renderDeliveries: (files: DeliveredFile[], sessionId: string | null) => React.ReactNode;
	renderTurnFooter: (info: {
		turnIndex: number;
		timing?: TurnTiming;
		usage?: UsageDisplayTotal;
		running: boolean;
		replyText?: string;
		forkEntryId?: string;
		forkMatchText?: string;
	}) => React.ReactNode;
}

/** 收集每个用户轮次的首个可见 assistant 行 key，保证每轮只渲染一次助手头与 Bot 头像 */
export function collectFirstAssistantRowKeys(
	rows: readonly ChatRow[],
	renderMessage?: (message: UIMessage) => React.ReactNode | undefined,
): Set<string> {
	const keys = new Set<string>();
	let seenAssistantInTurn = false;
	for (const row of rows) {
		if (row.kind === "turnDiff") {
			seenAssistantInTurn = false;
			continue;
		}
		if (row.kind !== "message") continue;
		if (row.message.kind === "user") {
			seenAssistantInTurn = false;
			continue;
		}
		if (row.message.kind !== "assistant") continue;
		if (!isVisibleAssistantMessage(row.message)) continue;
		if (renderMessage?.(row.message) !== undefined) continue;
		if (!seenAssistantInTurn) {
			keys.add(row.key);
			seenAssistantInTurn = true;
		}
	}
	return keys;
}

/** 按用户轮次归属建立 assistant messageId → TurnTiming 索引 */
export function buildTurnTimingByMessageId(
	messages: readonly UIMessage[],
	turnTimings: readonly TurnTiming[],
): Map<string, TurnTiming> {
	const map = new Map<string, TurnTiming>();
	let turnIndex = -1;
	for (const message of messages) {
		if (message.kind === "user") {
			turnIndex += 1;
			continue;
		}
		if (message.kind === "assistant") {
			const timing = turnTimings[turnIndex];
			if (timing) map.set(message.id, timing);
		}
	}
	return map;
}

function renderMetaGroupRow(
	row: Extract<ChatRow, { kind: "metaGroup" }>,
	ctx: MessageRowRenderContext,
): React.ReactNode {
	const delivered = row.items.flatMap((item) =>
		item.tools
			.filter((tool) => tool.name === DELIVER_TOOL && tool.state === "done")
			.flatMap((tool) => parseDeliveryArgs(tool.args)),
	);
	const group = (
		<MetaGroup
			items={row.items}
			working={row.working}
			endImmediately={row.endImmediately}
			subagentCount={row.subagentCount}
			statusText={row.statusText}
		/>
	);
	if (!delivered.length) return group;
	return (
		<div>
			{group}
			{ctx.renderDeliveries(delivered, ctx.activeSessionId ? String(ctx.activeSessionId) : null)}
		</div>
	);
}

/** 单条 ChatRow → JSX 映射（供 MessageList 挂载窗口复用） */
export function renderChatRow(row: ChatRow, ctx: MessageRowRenderContext): React.ReactNode {
	if (row.kind === "turnDiff") {
		const turnIndex = row.timing?.turnIndex ?? row.changes?.turnIndex ?? -1;
		const forkTarget = turnIndex >= 0 ? ctx.turnMetaByIndex.forkTargets.get(turnIndex) : undefined;
		return ctx.renderTurnFooter({
			turnIndex,
			timing: row.timing,
			usage: turnIndex >= 0 ? ctx.turnUsages[turnIndex] : undefined,
			running: row.running,
			replyText: turnIndex >= 0 ? ctx.turnMetaByIndex.replies.get(turnIndex) : undefined,
			forkEntryId: forkTarget?.entryId,
			forkMatchText: forkTarget?.matchText,
		});
	}
	if (row.kind === "metaGroup") {
		return renderMetaGroupRow(row, ctx);
	}
	if (row.kind === "streamingSubagents") {
		if (row.runs.length === 0) return null;
		return (
			<div className="msg-enter">
				<SubagentRunsStrip
					runs={row.runs}
					chain={extractChainNodesFromRuns(row.runs, [])}
					parentSessionId={ctx.activeSessionId}
				/>
			</div>
		);
	}
	const custom = ctx.renderMessage?.(row.message);
	if (custom !== undefined) return custom;
	const showHeader = ctx.firstAssistantRowKeys ? ctx.firstAssistantRowKeys.has(row.key) : true;
	const timing =
		row.message.kind === "assistant"
			? row.streaming
				? ctx.turnTimings.at(-1)
				: ctx.turnTimingByMessageId.get(row.message.id)
			: undefined;
	const stepCount = timing ? ctx.turnInspectors[timing.turnIndex]?.tools.length : 0;
	const artifactCount =
		row.message.kind === "assistant"
			? timing
				? (ctx.turnMetaByIndex.artifactCounts.get(timing.turnIndex) ?? 0)
				: 0
			: undefined;
	return (
		<MessageItem
			message={row.message}
			metaInGroup={row.metaInGroup}
			showHeader={showHeader}
			showActions={row.showActions}
			showCopyAction={ctx.showCopyAction}
			showForkAction={ctx.showForkAction}
			showRecallAction={ctx.showRecallAction}
			disableErrorRecovery={ctx.disableErrorRecovery}
			streaming={row.streaming}
			sessionId={ctx.activeSessionId}
			turnTiming={timing}
			turnStepCount={stepCount ? stepCount : undefined}
			turnArtifactCount={artifactCount}
		/>
	);
}
