import type { PendingQueueItem, QueueActionKind } from "@drone/shared";
import { useEffect, useId, useState } from "react";
import { useT } from "../../i18n";
import { MetaTag, StatusChip, V2Button } from "../primitives";
import "./pending-queue.css";

export interface PendingQueueStackProps {
	items: readonly PendingQueueItem[];
	disabled?: boolean;
	onAction: (itemId: string, action: QueueActionKind) => void;
}

function ChevronGlyph({ open }: { open: boolean }) {
	return (
		<svg
			width="12"
			height="12"
			viewBox="0 0 24 24"
			fill="none"
			stroke="currentColor"
			strokeWidth="2"
			strokeLinecap="round"
			strokeLinejoin="round"
			aria-hidden="true"
			className={`v2-pq-chevron${open ? " is-open" : ""}`}
		>
			<polyline points="9 6 15 12 9 18" />
		</svg>
	);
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
	return (
		<div
			className={`v2-pq-card${isSteer ? " is-steer" : ""}`}
			data-testid="pending-queue-card"
			data-item-id={item.id}
			data-kind={item.kind}
		>
			{showToggle ? (
				<span className="v2-pq-toggle-slot">
					<V2Button
						variant="ghost"
						size="xs"
						iconOnly
						aria-expanded={expanded}
						aria-controls={listId}
						aria-label={expanded ? t("composer.queueCollapse") : t("composer.queueExpand")}
						data-testid="pending-queue-toggle"
						onClick={onToggle}
					>
						<ChevronGlyph open={expanded} />
					</V2Button>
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
			<div className="v2-pq-actions">
				{isSteer ? (
					<V2Button
						variant="ghost"
						size="sm"
						disabled={disabled}
						data-testid="pending-queue-unsteer"
						onClick={() => onAction(item.id, "unsteer")}
					>
						{t("composer.queueUnsteer")}
					</V2Button>
				) : (
					<V2Button
						variant="secondary"
						size="sm"
						disabled={disabled}
						data-testid="pending-queue-steer"
						onClick={() => onAction(item.id, "steer")}
					>
						{t("composer.queueSteer")}
					</V2Button>
				)}
				<V2Button
					variant="ghost"
					size="sm"
					disabled={disabled}
					data-testid="pending-queue-takeback"
					onClick={() => onAction(item.id, "takeBack")}
				>
					{t("composer.queueRestore")}
				</V2Button>
				<V2Button
					variant="ghost"
					size="sm"
					disabled={disabled}
					data-testid="pending-queue-delete"
					onClick={() => onAction(item.id, "delete")}
				>
					{t("composer.queueDelete")}
				</V2Button>
			</div>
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
