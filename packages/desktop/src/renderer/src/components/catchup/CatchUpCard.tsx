import type { CatchUpItem } from "@drone/shared";
import { useState } from "react";
import { useT } from "../../i18n";
import { useBotsStore } from "../../stores/bots";
import { useUiStore } from "../../stores/ui";
import { Button } from "../ui/Button";
import { itemSentence, orderWaiting } from "./catch-up-format";
import { useCatchUp } from "./use-catch-up";

/** 「发生过的」最多列这么多条，其余只写条数。 */
const HAPPENED_SHOWN = 12;

/** 点进去：打开 Bot 页并选中这个 bot（任务书卡与确认都在它的详情里）。 */
function openBot(botId: string): void {
	useBotsStore.getState().select(botId);
	useUiStore.getState().setView("bots");
}

function WaitingItem({ item, onResolve }: { item: CatchUpItem; onResolve: (taskId: string) => void }) {
	const t = useT();
	const resolvable = item.kind !== "awaiting-confirmation" && item.taskId;
	return (
		<li className="flex flex-wrap items-center gap-2" data-kind={item.kind}>
			<button
				type="button"
				className="min-w-0 flex-1 text-left text-ink hover:underline"
				title={t("catchUp.open")}
				onClick={() => openBot(item.botId)}
			>
				{itemSentence(t, item)}
			</button>
			{resolvable && (
				<Button size="sm" variant="secondary" onClick={() => item.taskId && onResolve(item.taskId)}>
					{t("catchUp.handled")}
				</Button>
			)}
		</li>
	);
}

/**
 * 晨间简报：主区顶部的一张卡。先列等你定的（等你确认的 bot、卡住了带问题的、有疑点的），每条一句话、
 * 可点进去；再列上次看过之后发生过的（完成、跳过及原因、错过几次）。「看过了」只收起后一段。
 */
export function CatchUpCard() {
	const t = useT();
	const { data, error, markSeen, resolve } = useCatchUp();
	const [collapsed, setCollapsed] = useState(false);
	if (!data || (data.waiting.length === 0 && data.happened.length === 0)) return null;
	const waiting = orderWaiting(data.waiting);
	const happened = data.happened.slice(0, HAPPENED_SHOWN);
	const more = data.happened.length - happened.length;
	return (
		<section
			className="mx-auto mt-3 max-h-[38vh] w-[calc(100%-2rem)] max-w-[760px] shrink-0 overflow-y-auto rounded-2xl border border-border bg-surface px-4 py-3 text-[12px] shadow-soft"
			aria-label={t("catchUp.title")}
			data-testid="catch-up-card"
		>
			<header className="flex flex-wrap items-center gap-2">
				<button
					type="button"
					className="inline-flex items-center gap-2 text-left text-[13px] font-semibold text-ink hover:opacity-80"
					aria-expanded={!collapsed}
					onClick={() => setCollapsed((v) => !v)}
				>
					<span className="text-[11px] text-ink-faint">{collapsed ? "▸" : "▾"}</span>
					<span>{t("catchUp.title")}</span>
				</button>
				{waiting.length > 0 && (
					<span className="rounded-full border border-warn/40 bg-warn/10 px-2 py-0.5 text-[10px] font-medium text-warn">
						{t("catchUp.waiting", { count: waiting.length })}
					</span>
				)}
				<span className="text-[11px] text-ink-faint">
					{data.since > 0
						? t("catchUp.since", { time: new Date(data.since).toLocaleString() })
						: t("catchUp.sinceNever")}
				</span>
				{data.happened.length > 0 && (
					<Button size="sm" className="ml-auto" title={t("catchUp.seenHint")} onClick={() => void markSeen()}>
						{t("catchUp.seen")}
					</Button>
				)}
			</header>
			{error && (
				<p className="mt-2 text-err" role="alert">
					{t("catchUp.seenFailed", { detail: error })}
				</p>
			)}
			{!collapsed && waiting.length > 0 && (
				<section
					className="mt-3 rounded-xl border border-warn/40 bg-warn/5 p-3"
					data-testid="catch-up-waiting"
				>
					<h3 className="font-semibold text-warn">{t("catchUp.waiting", { count: waiting.length })}</h3>
					<ol className="mt-1 space-y-1">
						{waiting.map((item) => (
							<WaitingItem key={`${item.kind}:${item.taskId}:${item.at}`} item={item} onResolve={resolve} />
						))}
					</ol>
				</section>
			)}
			{!collapsed && happened.length > 0 && (
				<section className="mt-3" data-testid="catch-up-happened">
					<h3 className="font-semibold text-ink-2">
						{t("catchUp.happened", { count: data.happened.length })}
					</h3>
					<ul className="mt-1 list-disc space-y-1 pl-5 text-ink-2">
						{happened.map((item) => (
							<li key={`${item.kind}:${item.taskId}:${item.at}`} data-kind={item.kind}>
								{itemSentence(t, item)}
							</li>
						))}
					</ul>
					{more > 0 && <p className="mt-1 text-ink-faint">+{more}</p>}
				</section>
			)}
		</section>
	);
}
