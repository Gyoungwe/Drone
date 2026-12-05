import type { ItemRecord, WaitRecord } from "@drone/shared";
import { useEffect, useMemo, useRef, useState } from "react";
import { useT } from "../../i18n";
import { armedWaitsByItem, type GroupedItems, groupItems, useItemsStore } from "../../stores/items";
import { ClampableText } from "./ClampableText";
import {
	answerHomeItem,
	confirmAndCloseItem,
	formatItemDeadline,
	getItemJumpLabel,
	isTerminalItem,
	jumpToItemResult,
} from "./item-navigation";
import "./items-panel.css";

type ItemsTab = "needs_you" | "active" | "done";
const MAX_VISIBLE_ITEMS = 3;
const STACKED_OPTION_THRESHOLD = 26;

type CardClose = (item: ItemRecord) => void;
type AnswerFn = (itemId: string, answer: string) => Promise<boolean>;

interface CardHeadProps {
	item: ItemRecord;
	dotClass: string;
	badge: string;
	badgeWarn?: boolean;
	busy: boolean;
	onClose: CardClose;
}

function ItemCardHead({ item, dotClass, badge, badgeWarn, busy, onClose }: CardHeadProps) {
	const t = useT();
	const jumpLabel = getItemJumpLabel(item, t);
	return (
		<div className="v2-item-head">
			<span className={`v2-item-dot ${dotClass}`} aria-hidden="true" />
			<h4 className="v2-item-title">{item.title}</h4>
			<span className={`v2-item-badge${badgeWarn ? " is-warn" : ""}`}>{badge}</span>
			<div className="v2-item-actions">
				{jumpLabel && (
					<button
						type="button"
						className="v2-item-action-btn is-jump"
						data-testid="v2-item-jump-result"
						onClick={() => void jumpToItemResult(item)}
					>
						{jumpLabel}
					</button>
				)}
				<button
					type="button"
					className="v2-item-action-btn is-close"
					data-testid="v2-item-close"
					disabled={busy}
					onClick={() => onClose(item)}
				>
					{isTerminalItem(item) ? t("home.items.removeItem") : t("home.items.closeItem")}
				</button>
			</div>
		</div>
	);
}

function NeedsYouAskForm(p: {
	itemId: string;
	openAsk: ItemRecord["asks"][number];
	busy: boolean;
	onAnswer: AnswerFn;
}) {
	const { itemId, openAsk, busy, onAnswer } = p;
	const t = useT();
	const [custom, setCustom] = useState("");
	const stacked = Boolean(openAsk.options?.some((opt) => opt.length > STACKED_OPTION_THRESHOLD));
	const submit = () => {
		const trimmed = custom.trim();
		if (!trimmed || busy) return;
		void onAnswer(itemId, trimmed).then((ok) => {
			if (ok) setCustom("");
		});
	};
	return (
		<div className="v2-item-ask">
			<ClampableText text={openAsk.question} className="v2-item-question" testId="v2-item-question" />
			{openAsk.options && openAsk.options.length > 0 && (
				<div className={`v2-item-options${stacked ? " is-stacked" : ""}`}>
					{openAsk.options.map((opt, idx) => {
						const rec = openAsk.recommended === idx;
						return (
							<button
								key={opt}
								type="button"
								disabled={busy}
								className={`v2-item-opt${rec ? " is-recommended" : ""}`}
								data-testid={rec ? "v2-item-opt-recommended" : "v2-item-opt"}
								onClick={() => void onAnswer(itemId, opt)}
							>
								<span className="v2-item-opt-text">{opt}</span>
								{rec && <span className="v2-item-rec-tag">{t("home.items.recommended")}</span>}
							</button>
						);
					})}
				</div>
			)}
			<div className="v2-item-reply">
				<input
					type="text"
					className="v2-item-input"
					aria-label={t("home.items.customPlaceholder")}
					value={custom}
					disabled={busy}
					placeholder={t("home.items.customPlaceholder")}
					onChange={(e) => setCustom(e.target.value)}
					onKeyDown={(e) => {
						if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing && e.keyCode !== 229) {
							e.preventDefault();
							submit();
						}
					}}
				/>
				<button
					type="button"
					className="v2-item-submit"
					disabled={busy || !custom.trim()}
					onClick={submit}
					data-testid="v2-item-custom-submit"
				>
					{t("home.items.reply")}
				</button>
			</div>
		</div>
	);
}

function ItemCard(p: {
	item: ItemRecord;
	waits: readonly WaitRecord[];
	busy: boolean;
	onAnswer: AnswerFn;
	onClose: CardClose;
}) {
	const { item, waits, busy, onAnswer, onClose } = p;
	const t = useT();
	const needsYou = item.status === "needs_you";
	const openAsk = needsYou ? (item.asks.find((ask) => !ask.answer) ?? item.asks.at(-1)) : undefined;
	const dotClass = needsYou ? "is-warn" : isTerminalItem(item) ? "is-done" : "is-active";
	const badge = needsYou ? t("home.items.needsYouBadge") : t(`home.items.status.${item.status}`);
	return (
		<article
			className={`v2-item-card${needsYou ? " is-needs-you" : ""}`}
			data-testid={needsYou ? "v2-item-needs-you" : "v2-item-row"}
			data-item-id={item.id}
		>
			<ItemCardHead
				item={item}
				dotClass={dotClass}
				badge={badge}
				badgeWarn={needsYou}
				busy={busy}
				onClose={onClose}
			/>
			{needsYou && item.description && (
				<ClampableText text={item.description} className="v2-item-desc" testId="v2-item-desc" />
			)}
			{item.doneMeans && (
				<ClampableText
					text={item.doneMeans}
					prefix={t("home.items.doneMeans")}
					className="v2-item-done-means"
					testId={needsYou ? "v2-item-done-means" : undefined}
				/>
			)}
			{!needsYou && item.waitingOn && (
				<ClampableText
					text={item.waitingOn}
					prefix={t("home.items.waitingOn")}
					className="v2-item-wait-line"
				/>
			)}
			{openAsk && <NeedsYouAskForm itemId={item.id} openAsk={openAsk} busy={busy} onAnswer={onAnswer} />}
			{!needsYou && waits.length > 0 && (
				<ul className="v2-item-waits" data-testid="v2-item-waits">
					{waits.map((wait) => {
						const deadline = formatItemDeadline(wait.deadlineAt);
						return (
							<li key={wait.id} className="v2-item-wait-chip">
								{wait.eventTopic && <span className="v2-item-mono">{wait.eventTopic}</span>}
								{deadline && (
									<span className="v2-item-mono">{t("home.items.deadline", { time: deadline })}</span>
								)}
							</li>
						);
					})}
				</ul>
			)}
		</article>
	);
}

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
			<button type="button" className="v2-items-expand-btn" data-testid="v2-items-expand" onClick={onExpand}>
				{t("home.items.expandPanel")}
			</button>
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
	const tabs: Array<{ id: ItemsTab; label: string; warn?: boolean }> = [
		{
			id: "needs_you",
			label: t("home.items.tabNeedsYou", { count: grouped.needsYou.length }),
			warn: grouped.needsYou.length > 0,
		},
		{ id: "active", label: t("home.items.tabActive", { count: grouped.active.length }) },
		{ id: "done", label: t("home.items.tabDone", { count: grouped.done.length }) },
	];
	return (
		<header className="v2-items-head">
			<span className="v2-items-heading">{t("home.items.title")}</span>
			<div className="v2-items-head-right">
				<div className="v2-items-tabs" role="tablist">
					{tabs.map((entry) => (
						<button
							key={entry.id}
							type="button"
							role="tab"
							aria-selected={tab === entry.id}
							className={`v2-items-tab${tab === entry.id ? " is-active" : ""}${entry.warn ? " has-warn" : ""}`}
							onClick={() => onSelectTab(entry.id)}
						>
							{entry.label}
						</button>
					))}
				</div>
				<button
					type="button"
					className="v2-items-collapse-btn"
					data-testid="v2-items-collapse"
					onClick={onCollapse}
				>
					{t("home.items.collapsePanel")} ×
				</button>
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
	const items = useItemsStore((s) => s.items);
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
	const grouped = useMemo(() => groupItems(items), [items]);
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
