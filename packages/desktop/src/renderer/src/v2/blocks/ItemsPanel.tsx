import type { ItemRecord, WaitRecord } from "@drone/shared";
import { useEffect, useMemo, useRef, useState } from "react";
import { useT } from "../../i18n";
import { armedWaitsByItem, type GroupedItems, useItemsStore } from "../../stores/items";
import { UnderlineTabs, V2Button } from "../primitives";
import { type CardClose, ItemCard } from "./ItemCard";
import { answerHomeItem, confirmAndCloseItem } from "./item-navigation";
import { useGroupedItems } from "./use-grouped-items";
import "./items-panel.css";

type ItemsTab = "needs_you" | "active" | "done";
const MAX_VISIBLE_ITEMS = 3;

function CollapsedItemsBar(p: { grouped: GroupedItems; hasNewNeedsYou: boolean; onExpand: () => void }) {
	const { grouped, hasNewNeedsYou, onExpand } = p;
	const t = useT();
	const pending = grouped.needsYou.length + grouped.active.length;
	const hasNeedsYou = grouped.needsYou.length > 0;
	return (
		<section
			className={`v2-items-collapsed-bar${hasNeedsYou ? " is-warn" : ""}${hasNewNeedsYou ? " is-new" : ""}`}
			data-testid="v2-items-collapsed-bar"
			data-has-new-needs-you={hasNewNeedsYou ? "true" : "false"}
			aria-label={t("home.items.title")}
		>
			<span className={`v2-item-dot${hasNeedsYou ? " is-warn" : " is-active"}`} aria-hidden="true" />
			<span className="v2-items-collapsed-text">
				{pending > 0
					? t("home.items.collapsedSummary", { count: pending })
					: t("home.items.collapsedDoneSummary", { count: grouped.done.length })}
			</span>
			{hasNewNeedsYou && (
				<span className="v2-items-new-badge" data-testid="v2-items-new-needs-you">
					{t("home.items.newNeedsYouAlert")}
				</span>
			)}
			<V2Button variant="secondary" size="xs" data-testid="v2-items-expand" onClick={onExpand}>
				{t("home.items.expandPanel")}
			</V2Button>
		</section>
	);
}

function ItemsPanelHeader(p: {
	tab: ItemsTab;
	grouped: GroupedItems;
	onSelectTab: (next: ItemsTab) => void;
	onCollapse: () => void;
}) {
	const { tab, grouped, onSelectTab, onCollapse } = p;
	const t = useT();
	const tabs: Array<{ id: ItemsTab; label: string }> = [
		{ id: "needs_you", label: t("home.items.tabNeedsYou", { count: grouped.needsYou.length }) },
		{ id: "active", label: t("home.items.tabActive", { count: grouped.active.length }) },
		{ id: "done", label: t("home.items.tabDone", { count: grouped.done.length }) },
	];
	return (
		<header className="v2-items-head">
			<span className="v2-items-heading">{t("home.items.title")}</span>
			<div className="v2-items-head-right">
				<UnderlineTabs<ItemsTab>
					ariaLabel={t("home.items.title")}
					value={tab}
					tabs={tabs}
					onChange={onSelectTab}
				/>
				<V2Button variant="ghost" size="xs" data-testid="v2-items-collapse" onClick={onCollapse}>
					{t("home.items.collapsePanel")} ×
				</V2Button>
			</div>
		</header>
	);
}

interface ItemsPanelListProps {
	visible: readonly ItemRecord[];
	waitMap: Record<string, WaitRecord[]>;
	answeringId: string | null;
	closingId: string | null;
	showAll: boolean;
	onToggleShowAll: () => void;
	onCloseItem: CardClose;
}

function ItemsPanelList(p: ItemsPanelListProps) {
	const { visible, waitMap, answeringId, closingId, showAll, onToggleShowAll, onCloseItem } = p;
	const t = useT();
	if (visible.length === 0) return <p className="v2-items-empty">{t("home.items.emptyTab")}</p>;
	const hiddenCount = Math.max(0, visible.length - MAX_VISIBLE_ITEMS);
	const displayed = showAll || hiddenCount === 0 ? visible : visible.slice(0, MAX_VISIBLE_ITEMS);
	return (
		<div className="v2-items-list">
			{displayed.map((item) => (
				<ItemCard
					key={item.id}
					item={item}
					waits={waitMap[item.id] ?? []}
					busy={answeringId === item.id || closingId === item.id}
					onAnswer={answerHomeItem}
					onClose={onCloseItem}
				/>
			))}
			{hiddenCount > 0 && (
				<button
					type="button"
					className="v2-items-more-btn"
					aria-expanded={showAll}
					data-testid="v2-items-more-toggle"
					onClick={onToggleShowAll}
				>
					{showAll ? t("home.items.showLessItems") : t("home.items.showMoreItems", { count: hiddenCount })}
				</button>
			)}
		</div>
	);
}

/**
 * B3 主页「等你定 / 研究事项」聚合区块：
 * 支持单条关闭/移除、面板收起为药丸条（新待定自动提醒）以及一键跳转任务结果页。
 */
export function ItemsPanel() {
	const t = useT();
	const { items, grouped } = useGroupedItems();
	const waits = useItemsStore((s) => s.waits);
	const loaded = useItemsStore((s) => s.loaded);
	const answeringId = useItemsStore((s) => s.answeringId);
	const closingId = useItemsStore((s) => s.closingId);
	const panelCollapsed = useItemsStore((s) => s.panelCollapsed);
	const setPanelCollapsed = useItemsStore((s) => s.setPanelCollapsed);
	const [tab, setTab] = useState<ItemsTab>("needs_you");
	const [showAll, setShowAll] = useState(false);
	const seenNeedsYouRef = useRef<Set<string>>(new Set());

	useEffect(() => {
		void useItemsStore.getState().load();
		return useItemsStore.getState().subscribe();
	}, []);
	const waitMap = useMemo(() => armedWaitsByItem(waits), [waits]);
	useEffect(() => {
		if (!panelCollapsed) seenNeedsYouRef.current = new Set(grouped.needsYou.map((item) => item.id));
	}, [panelCollapsed, grouped.needsYou]);
	useEffect(() => {
		if (grouped.needsYou.length === 0 && tab === "needs_you" && grouped.active.length > 0) setTab("active");
	}, [grouped.needsYou.length, grouped.active.length, tab]);

	if (!loaded || items.length === 0) return null;
	const hasNewNeedsYou =
		panelCollapsed && grouped.needsYou.some((item) => !seenNeedsYouRef.current.has(item.id));
	if (panelCollapsed) {
		return (
			<CollapsedItemsBar
				grouped={grouped}
				hasNewNeedsYou={hasNewNeedsYou}
				onExpand={() => setPanelCollapsed(false)}
			/>
		);
	}
	const visible = tab === "needs_you" ? grouped.needsYou : tab === "active" ? grouped.active : grouped.done;
	return (
		<section className="v2-items-panel" data-testid="v2-items-panel" aria-label={t("home.items.title")}>
			<ItemsPanelHeader
				tab={tab}
				grouped={grouped}
				onSelectTab={(next) => {
					setTab(next);
					setShowAll(false);
				}}
				onCollapse={() => setPanelCollapsed(true)}
			/>
			<ItemsPanelList
				visible={visible}
				waitMap={waitMap}
				answeringId={answeringId}
				closingId={closingId}
				showAll={showAll}
				onToggleShowAll={() => setShowAll((prev) => !prev)}
				onCloseItem={(item) => void confirmAndCloseItem(item, t)}
			/>
		</section>
	);
}
