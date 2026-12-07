import type { BotSummary, MemoryEntryView, MemorySource } from "@drone/shared";
import { BotAvatar, resolveBotAvatar } from "../../components/bots/BotAvatar";
import { cleanBotText } from "../../components/bots/BotText";
import { formatRunTime } from "../../components/bots/bot-format";
import { useT } from "../../i18n";
import { TrashButton } from "./KnParts";

/** 记忆层一行：标题 + 内容（两行截断），下方一行淡字：类型、谁记的、时间、状态；右侧改 / 删。 */

function Author({ entry, bots }: { entry: MemoryEntryView; bots: readonly BotSummary[] }) {
	const t = useT();
	if (entry.authorKind !== "bot") return <span>{t(`memoryPage.author.${entry.authorKind}`)}</span>;
	const id = entry.botId ?? "";
	const bot = bots.find((item) => item.id === id);
	const name = cleanBotText(bot?.name ?? id, true);
	return (
		<span className="v2-kn-memory-author">
			<BotAvatar kind={resolveBotAvatar(bot?.avatar, name)} size={24} />
			{t("memoryPage.author.bot", { name })}
		</span>
	);
}

function Claim({ entry }: { entry: MemoryEntryView }) {
	const t = useT();
	if (entry.claim)
		return <span className={`v2-kn-claim is-${entry.claim}`}>{t(`memoryPage.claim.${entry.claim}`)}</span>;
	return (
		<span className="v2-kn-claim is-unset">
			{t("memoryPage.claim.unset")}
			{entry.reviewAs === "judgment" ? ` · ${t("memoryPage.claim.reviewAsJudgment")}` : ""}
		</span>
	);
}

function Meta({ entry, bots }: { entry: MemoryEntryView; bots: readonly BotSummary[] }) {
	const t = useT();
	const at = entry.updatedAt ?? entry.createdAt;
	return (
		<div className="v2-kn-memory-meta">
			<Claim entry={entry} />
			<Author entry={entry} bots={bots} />
			<span className="v2-kn-mono">{at ? formatRunTime(at) : t("memoryPage.noTime")}</span>
			{entry.userEdited && <span>{t("memoryPage.userEdited")}</span>}
			{entry.promotedTo && <span>{t("memoryPage.v2.memory.promoted")}</span>}
			{entry.externallyModified && (
				<span className="v2-kn-memory-warn">{t("memoryPage.externallyModified")}</span>
			)}
		</div>
	);
}

function Sources({
	sources,
	onPickSource,
}: {
	sources?: readonly MemorySource[];
	onPickSource?: (source: MemorySource) => void;
}) {
	const t = useT();
	if (!sources?.length) return null;
	return (
		<div className="v2-kn-memory-sources" data-testid="v2-kn-memory-sources">
			{sources.map((src) => (
				<button
					key={`${src.kind}:${src.ref}`}
					type="button"
					className="v2-kn-source-chip"
					data-testid="v2-kn-source-chip"
					title={`${src.kind}: ${src.ref}`}
					onClick={(e) => {
						e.stopPropagation();
						onPickSource?.(src);
					}}
				>
					<span className="v2-kn-source-kind">{t(`memoryPage.v2.memory.sourceKind.${src.kind}`)}</span>
					<span className="v2-kn-source-ref">{src.label || src.ref}</span>
				</button>
			))}
		</div>
	);
}

export function MemoryRow({
	entry,
	bots,
	busy,
	selected,
	onSelect,
	onEdit,
	onDelete,
	onPickSource,
}: {
	entry: MemoryEntryView;
	bots: readonly BotSummary[];
	busy: boolean;
	selected?: boolean;
	onSelect?: () => void;
	onEdit: () => void;
	onDelete: () => void;
	onPickSource?: (source: MemorySource) => void;
}) {
	const t = useT();
	const title = cleanBotText(entry.title, true);
	return (
		<div className="v2-kn-memory" data-testid="v2-kn-memory-row" data-selected={selected || undefined}>
			{onSelect && (
				<button
					type="button"
					className="v2-kn-memory-hit"
					aria-label={title}
					aria-pressed={Boolean(selected)}
					onClick={onSelect}
				/>
			)}
			<div className="v2-kn-memory-head">
				<div className="v2-kn-memory-text">{title}</div>
				<span className="v2-kn-memory-actions">
					<button
						type="button"
						className="v2-kn-link"
						disabled={busy}
						onClick={(e) => {
							e.stopPropagation();
							onEdit();
						}}
					>
						{t("memoryPage.edit")}
					</button>
					<TrashButton label={t("memoryPage.delete")} disabled={busy} compact onClick={() => onDelete()} />
				</span>
			</div>
			{entry.body.trim() && <p className="v2-kn-memory-body">{cleanBotText(entry.body, true)}</p>}
			<Sources sources={entry.sources} onPickSource={onPickSource} />
			<Meta entry={entry} bots={bots} />
		</div>
	);
}
