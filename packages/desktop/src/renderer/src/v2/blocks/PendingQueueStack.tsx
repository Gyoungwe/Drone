import type { PendingQueueItem, QueueActionKind } from "@drone/shared";
import { useEffect, useId, useState } from "react";
import { ComposeIcon, ExpandArrowIcon, QueueDownIcon, SteerUpIcon, TrashIcon } from "../../components/icons";
import { Tooltip } from "../../components/ui/Tooltip";
import { useT } from "../../i18n";
import { MetaTag, StatusChip, V2Button } from "../primitives";
import "./pending-queue.css";

export interface PendingQueueStackProps {
	items: readonly PendingQueueItem[];
	disabled?: boolean;
	onAction: (itemId: string, action: QueueActionKind) => void;
}

interface CardRowProps {
	item: PendingQueueItem;
	disabled: boolean;
	showToggle: boolean;
	expanded: boolean;
	listId: string;
	onToggle: () => void;
	onAction: (itemId: string, action: QueueActionKind) => void;
}

function PendingQueueActions({
	itemId,
	isSteer,
	disabled,
	onAction,
}: {
	itemId: string;
	isSteer: boolean;
	disabled: boolean;
	onAction: (itemId: string, action: QueueActionKind) => void;
}) {
	const t = useT();
	const steerLabel = isSteer ? t("composer.queueUnsteerTip") : t("composer.queueSteerTip");
	const restoreLabel = t("composer.queueRestoreTip");
	const deleteLabel = t("composer.queueDeleteTip");
	return (
		<div className="v2-pq-actions">
			<Tooltip side="top" label={steerLabel}>
				<V2Button
					variant="ghost"
					size="sm"
					iconOnly
					disabled={disabled}
					className={isSteer ? undefined : "v2-pq-steer-btn"}
					aria-label={steerLabel}
					data-testid={isSteer ? "pending-queue-unsteer" : "pending-queue-steer"}
					onClick={() => onAction(itemId, isSteer ? "unsteer" : "steer")}
				>
					{isSteer ? <QueueDownIcon size={14} /> : <SteerUpIcon size={14} />}
				</V2Button>
			</Tooltip>
			<Tooltip side="top" label={restoreLabel}>
				<V2Button
					variant="ghost"
					size="sm"
					iconOnly
					disabled={disabled}
					aria-label={restoreLabel}
					data-testid="pending-queue-takeback"
					onClick={() => onAction(itemId, "takeBack")}
				>
					<ComposeIcon size={14} />
				</V2Button>
			</Tooltip>
			<Tooltip side="top" align="end" label={deleteLabel}>
				<V2Button
					variant="ghost"
					size="sm"
					iconOnly
					disabled={disabled}
					className="v2-pq-delete-btn"
					aria-label={deleteLabel}
					data-testid="pending-queue-delete"
					onClick={() => onAction(itemId, "delete")}
				>
					<TrashIcon size={14} />
				</V2Button>
			</Tooltip>
		</div>
	);
}

function PendingQueueCard({
	item,
	disabled,
	showToggle,
	expanded,
	listId,
	onToggle,
	onAction,
}: CardRowProps) {
	const t = useT();
	const isSteer = item.kind === "steer";
	const toggleLabel = expanded ? t("composer.queueCollapse") : t("composer.queueExpand");
	return (
		<div
			className={`v2-pq-card${isSteer ? " is-steer" : ""}`}
			data-testid="pending-queue-card"
			data-item-id={item.id}
			data-kind={item.kind}
		>
			{showToggle ? (
				<span className="v2-pq-toggle-slot">
					<Tooltip side="top" label={toggleLabel}>
						<V2Button
							variant="ghost"
							size="xs"
							iconOnly
							aria-expanded={expanded}
							aria-controls={listId}
							aria-label={toggleLabel}
							data-testid="pending-queue-toggle"
							onClick={onToggle}
						>
							<ExpandArrowIcon size={12} className={`v2-pq-chevron${expanded ? " is-open" : ""}`} />
						</V2Button>
					</Tooltip>
				</span>
			) : (
				<span className="v2-pq-toggle-slot" data-testid="pending-queue-toggle-slot" aria-hidden="true" />
			)}
			<div className="v2-pq-body">
				{isSteer && <StatusChip tone="working">{t("composer.queueSteeringBadge")}</StatusChip>}
				<span className="v2-pq-text" title={item.text}>
					{item.text}
				</span>
				{item.attachmentCount && item.attachmentCount > 0 ? (
					<MetaTag testId="pending-queue-attachment-tag">
						{t("composer.queueAttachments", { count: item.attachmentCount })}
					</MetaTag>
				) : null}
			</div>
			<PendingQueueActions itemId={item.id} isSteer={isSteer} disabled={disabled} onAction={onAction} />
		</div>
	);
}

/**
 * 待发送消息 3 条卡片堆：位于 ResearchComposer 正上方，严格由后端 queue_update 驱动。
 * - 单条：隐藏折叠箭头，但保留 24px 对齐槽位防按钮跳动；
 * - 多条折叠态：顶层卡片完整可操作，下层仅露底边轮廓（不画正文防透字，aria-hidden 且无聚焦子项）；
 * - 多条展开态：逐条展示提前引导 / 撤回排队 / 取回编辑 / 删除动作。
 */
export function PendingQueueStack({ items, disabled = false, onAction }: PendingQueueStackProps) {
	const t = useT();
	const listId = useId();
	const [expanded, setExpanded] = useState(false);

	useEffect(() => {
		if (items.length <= 1 && expanded) setExpanded(false);
	}, [items.length, expanded]);

	if (items.length === 0) return null;

	const isMulti = items.length > 1;
	const visibleItems = isMulti && !expanded ? items.slice(0, 1) : items;
	const hiddenCount = isMulti && !expanded ? Math.min(items.length - 1, 2) : 0;

	return (
		<div
			className="v2-pq-stack"
			data-testid="pending-queue-stack"
			data-expanded={String(isMulti && expanded)}
		>
			<ol id={listId} className="v2-pq-list" aria-label={t("composer.queueCount", { count: items.length })}>
				{visibleItems.map((item, idx) => (
					<li key={item.id}>
						<PendingQueueCard
							item={item}
							disabled={disabled}
							showToggle={isMulti && idx === 0}
							expanded={expanded}
							listId={listId}
							onToggle={() => setExpanded((prev) => !prev)}
							onAction={onAction}
						/>
					</li>
				))}
			</ol>
			{hiddenCount > 0 && (
				<div className="v2-pq-under-wrap" aria-hidden="true">
					{Array.from({ length: hiddenCount }, (_, i) => (
						<div
							key={items[i + 1]?.id ?? `under-${i}`}
							className="v2-pq-under"
							data-depth={i + 1}
							data-testid="pending-queue-under-card"
							aria-hidden="true"
						/>
					))}
				</div>
			)}
		</div>
	);
}
