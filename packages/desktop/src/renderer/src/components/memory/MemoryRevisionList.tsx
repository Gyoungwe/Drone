import type { BotSummary, MemoryEntries, MemoryRevisionView } from "@drone/shared";
import { useT } from "../../i18n";
import { cleanBotText } from "../bots/BotText";
import { formatRunTime } from "../bots/bot-format";
import { Button } from "../ui/Button";
import { clearedCount, notUndoableText, refKey, revisionKey } from "./memory-format";

/** 改动记录里条目的名字：按层 + 种类 + 文件名 / 编号对上现有条目；对不上就是已经不在的那条。 */
function useEntryTitles(entries: MemoryEntries | null): Map<string, string> {
	const titles = new Map<string, string>();
	for (const entry of [...(entries?.project ?? []), ...(entries?.global ?? [])])
		titles.set(refKey(entry.ref), cleanBotText(entry.title, true));
	return titles;
}

function RevisionItem({
	revision,
	title,
	bots,
	busy,
	onUndo,
}: {
	revision: MemoryRevisionView;
	title: string | undefined;
	bots: readonly BotSummary[];
	busy: boolean;
	onUndo: (id: number) => void;
}) {
	const t = useT();
	const botId = revision.actor?.startsWith("bot:") ? revision.actor.slice(4) : null;
	const who =
		revision.actorKind === "bot"
			? cleanBotText(bots.find((bot) => bot.id === botId)?.name ?? botId ?? "", true)
			: t(`memoryPage.author.${revision.actorKind}`);
	const entry =
		revision.action === "clear"
			? t("memoryPage.history.cleared", { count: clearedCount(revision) })
			: (title ?? t("memoryPage.history.gone"));
	const reasonId = `revision-${revision.id}-reason`;
	return (
		<li className="flex flex-wrap items-center gap-x-2 gap-y-1 border-t border-border/60 py-2 text-[12px]">
			<span className="text-[11px] text-ink-faint">{formatRunTime(revision.at)}</span>
			<span className="min-w-0 flex-1 text-ink-2 [overflow-wrap:anywhere]">
				{t("memoryPage.history.line", {
					who,
					action: t(`memoryPage.history.action.${revision.action}`),
					entry,
				})}
				{revision.undoOf ? ` ${t("memoryPage.history.undoOf")}` : ""}
			</span>
			<Button
				size="sm"
				variant="secondary"
				disabled={busy || !revision.undoable}
				aria-describedby={revision.undoable ? undefined : reasonId}
				onClick={() => onUndo(revision.id)}
			>
				{t("memoryPage.history.undo")}
			</Button>
			{!revision.undoable && (
				<span id={reasonId} className="basis-full text-[11px] text-ink-faint">
					{notUndoableText(t, revision)}
				</span>
			)}
		</li>
	);
}

/** 改动记录：新的在前，逐条可撤销；不能撤销的按钮不可用并写明原因。 */
export function MemoryRevisionList({
	revisions,
	total,
	entries,
	bots,
	busy,
	onUndo,
	onMore,
}: {
	revisions: readonly MemoryRevisionView[];
	total: number;
	entries: MemoryEntries | null;
	bots: readonly BotSummary[];
	busy: boolean;
	onUndo: (id: number) => void;
	onMore: () => void;
}) {
	const t = useT();
	const titles = useEntryTitles(entries);
	return (
		<section className="mt-6" aria-label={t("memoryPage.history.title")}>
			<h2 className="text-[14px] font-semibold text-ink">{t("memoryPage.history.title")}</h2>
			{revisions.length === 0 ? (
				<p className="mt-1 text-[12px] text-ink-faint">{t("memoryPage.history.empty")}</p>
			) : (
				<ul className="mt-1">
					{revisions.map((revision) => (
						<RevisionItem
							key={revision.id}
							revision={revision}
							title={titles.get(revisionKey(revision))}
							bots={bots}
							busy={busy}
							onUndo={onUndo}
						/>
					))}
				</ul>
			)}
			{revisions.length < total && (
				<Button size="sm" className="mt-2" onClick={onMore}>
					{t("memoryPage.history.more")}
				</Button>
			)}
		</section>
	);
}
