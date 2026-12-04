import type { ItemRecord, WaitRecord } from "@drone/shared";
import { useEffect, useMemo, useState } from "react";
import { useT } from "../../i18n";
import { armedWaitsByItem, groupItems, useItemsStore } from "../../stores/items";
import { pushToast } from "../../stores/toasts";
import "./items-panel.css";

type ItemsTab = "needs_you" | "active" | "done";

function formatDeadline(iso?: string): string | null {
	if (!iso) return null;
	const ms = Date.parse(iso);
	if (Number.isNaN(ms)) return iso;
	const d = new Date(ms);
	const mm = String(d.getMonth() + 1).padStart(2, "0");
	const dd = String(d.getDate()).padStart(2, "0");
	const hh = String(d.getHours()).padStart(2, "0");
	const mi = String(d.getMinutes()).padStart(2, "0");
	return `${mm}-${dd} ${hh}:${mi}`;
}

function NeedsYouCard({
	item,
	busy,
	onAnswer,
}: {
	item: ItemRecord;
	busy: boolean;
	onAnswer: (itemId: string, answer: string) => void;
}) {
	const t = useT();
	const [custom, setCustom] = useState("");
	const openAsk = item.asks.find((ask) => !ask.answer) ?? item.asks.at(-1);
	const submit = () => {
		if (!custom.trim() || busy) return;
		onAnswer(item.id, custom.trim());
		setCustom("");
	};
	return (
		<article className="v2-item-card is-needs-you" data-testid="v2-item-needs-you" data-item-id={item.id}>
			<div className="v2-item-head">
				<span className="v2-item-dot is-warn" aria-hidden="true" />
				<h4 className="v2-item-title">{item.title}</h4>
				<span className="v2-item-badge is-warn">{t("home.items.needsYouBadge")}</span>
			</div>
			{item.doneMeans && (
				<p className="v2-item-done-means">
					<span className="v2-item-label">{t("home.items.doneMeans")}</span>
					{item.doneMeans}
				</p>
			)}
			{openAsk && (
				<div className="v2-item-ask">
					<p className="v2-item-question">{openAsk.question}</p>
					{openAsk.options && openAsk.options.length > 0 && (
						<div className="v2-item-options">
							{openAsk.options.map((opt, idx) => {
								const recommended = openAsk.recommended === idx;
								return (
									<button
										key={opt}
										type="button"
										disabled={busy}
										className={`v2-item-opt${recommended ? " is-recommended" : ""}`}
										data-testid={recommended ? "v2-item-opt-recommended" : "v2-item-opt"}
										onClick={() => onAnswer(item.id, opt)}
									>
										<span>{opt}</span>
										{recommended && <span className="v2-item-rec-tag">{t("home.items.recommended")}</span>}
									</button>
								);
							})}
						</div>
					)}
					<div className="v2-item-reply">
						<input
							type="text"
							className="v2-item-input"
							value={custom}
							disabled={busy}
							placeholder={t("home.items.customPlaceholder")}
							onChange={(e) => setCustom(e.target.value)}
							onKeyDown={(e) => {
								if (e.key === "Enter" && !e.shiftKey) {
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
			)}
		</article>
	);
}

function StatusItemCard({ item, waits }: { item: ItemRecord; waits: readonly WaitRecord[] }) {
	const t = useT();
	const waiting = item.status === "waiting";
	const done = item.status === "done" || item.status === "cancelled";
	return (
		<article className="v2-item-card" data-testid="v2-item-row" data-item-id={item.id}>
			<div className="v2-item-head">
				<span className={`v2-item-dot${done ? " is-done" : " is-active"}`} aria-hidden="true" />
				<h4 className="v2-item-title">{item.title}</h4>
				<span className="v2-item-badge">{t(`home.items.status.${item.status}`)}</span>
			</div>
			{item.doneMeans && (
				<p className="v2-item-done-means">
					<span className="v2-item-label">{t("home.items.doneMeans")}</span>
					{item.doneMeans}
				</p>
			)}
			{(waiting || item.waitingOn) && item.waitingOn && (
				<p className="v2-item-wait-line">
					<span className="v2-item-label">{t("home.items.waitingOn")}</span>
					{item.waitingOn}
				</p>
			)}
			{waits.length > 0 && (
				<ul className="v2-item-waits" data-testid="v2-item-waits">
					{waits.map((wait) => {
						const deadline = formatDeadline(wait.deadlineAt);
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

/**
 * B3 主页「等你定 / 研究事项」聚合区块：
 * 有待定项或活跃事项时呈现极简细线卡片与分段筛选；完全无事项时安静收敛不渲染。
 */
export function ItemsPanel() {
	const t = useT();
	const items = useItemsStore((s) => s.items);
	const waits = useItemsStore((s) => s.waits);
	const loaded = useItemsStore((s) => s.loaded);
	const answeringId = useItemsStore((s) => s.answeringId);
	const [tab, setTab] = useState<ItemsTab>("needs_you");

	useEffect(() => {
		void useItemsStore.getState().load();
		return useItemsStore.getState().subscribe();
	}, []);

	const grouped = useMemo(() => groupItems(items), [items]);
	const waitMap = useMemo(() => armedWaitsByItem(waits), [waits]);

	useEffect(() => {
		if (grouped.needsYou.length > 0) return;
		if (tab === "needs_you" && grouped.active.length > 0) setTab("active");
	}, [grouped.needsYou.length, grouped.active.length, tab]);

	if (!loaded || items.length === 0) return null;

	const handleAnswer = (itemId: string, answer: string) => {
		void useItemsStore
			.getState()
			.answer(itemId, answer)
			.then(() => pushToast("info", "home.items.answered"))
			.catch((err) =>
				pushToast("error", "home.items.answerFailed", err instanceof Error ? err.message : String(err)),
			);
	};

	const visible = tab === "needs_you" ? grouped.needsYou : tab === "active" ? grouped.active : grouped.done;

	return (
		<section className="v2-items-panel" data-testid="v2-items-panel" aria-label={t("home.items.title")}>
			<header className="v2-items-head">
				<span className="v2-items-heading">{t("home.items.title")}</span>
				<div className="v2-items-tabs" role="tablist">
					<button
						type="button"
						role="tab"
						aria-selected={tab === "needs_you"}
						className={`v2-items-tab${tab === "needs_you" ? " is-active" : ""}${grouped.needsYou.length > 0 ? " has-warn" : ""}`}
						onClick={() => setTab("needs_you")}
					>
						{t("home.items.tabNeedsYou", { count: grouped.needsYou.length })}
					</button>
					<button
						type="button"
						role="tab"
						aria-selected={tab === "active"}
						className={`v2-items-tab${tab === "active" ? " is-active" : ""}`}
						onClick={() => setTab("active")}
					>
						{t("home.items.tabActive", { count: grouped.active.length })}
					</button>
					<button
						type="button"
						role="tab"
						aria-selected={tab === "done"}
						className={`v2-items-tab${tab === "done" ? " is-active" : ""}`}
						onClick={() => setTab("done")}
					>
						{t("home.items.tabDone", { count: grouped.done.length })}
					</button>
				</div>
			</header>
			{visible.length === 0 ? (
				<p className="v2-items-empty">{t("home.items.emptyTab")}</p>
			) : (
				<div className="v2-items-list">
					{visible.map((item) =>
						item.status === "needs_you" ? (
							<NeedsYouCard
								key={item.id}
								item={item}
								busy={answeringId === item.id}
								onAnswer={handleAnswer}
							/>
						) : (
							<StatusItemCard key={item.id} item={item} waits={waitMap[item.id] ?? []} />
						),
					)}
				</div>
			)}
		</section>
	);
}
