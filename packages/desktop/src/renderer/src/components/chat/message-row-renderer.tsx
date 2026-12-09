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
import { MessageItem } from "./MessageItem";
import { MetaGroup } from "./MetaGroup";
import type { TurnDisplayMeta } from "./turn-meta";

export interface MessageRowRenderContext {
	activeSessionId: string | null;
	showCopyAction: boolean;
	showForkAction: boolean;
	turnUsages: readonly (UsageDisplayTotal | undefined)[];
	turnInspectors: readonly (RunInspectorTurn | undefined)[];
	turnTimings: readonly TurnTiming[];
	turnTimingByMessageId: ReadonlyMap<string, TurnTiming>;
	turnMetaByIndex: TurnDisplayMeta;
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
		return null;
	}
	const custom = ctx.renderMessage?.(row.message);
	if (custom !== undefined) return custom;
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
			showActions={row.showActions}
			showCopyAction={ctx.showCopyAction}
			showForkAction={ctx.showForkAction}
			streaming={row.streaming}
			sessionId={ctx.activeSessionId}
			turnTiming={timing}
			turnStepCount={stepCount ? stepCount : undefined}
			turnArtifactCount={artifactCount}
		/>
	);
}
