import type { BotSummary, MemoryEditPatch, MemoryEntryView } from "@drone/shared";
import { type FormEvent, useId, useState } from "react";
import { useT } from "../../i18n";
import { BotAvatar, resolveBotAvatar } from "../bots/BotAvatar";
import { BotText, cleanBotText } from "../bots/BotText";
import { formatRunTime } from "../bots/bot-format";
import { inputClass, labelClass } from "../bots/form-style";
import { Button } from "../ui/Button";

const TAG = "rounded-full border px-2 text-[11px] leading-[18px]";
const CLAIM_TONE = { fact: "border-ok/50 text-ok", judgment: "border-accent/50 text-accent" } as const;

/** 谁记的：bot 用它的形象与名字；你；系统自动记录；早期记录（来源未知）。 */
function Author({ entry, bots }: { entry: MemoryEntryView; bots: readonly BotSummary[] }) {
	const t = useT();
	if (entry.authorKind !== "bot")
		return <span className="font-medium text-ink-2">{t(`memoryPage.author.${entry.authorKind}`)}</span>;
	const id = entry.botId ?? "";
	const bot = bots.find((item) => item.id === id);
	const name = cleanBotText(bot?.name ?? id, true);
	return (
		<span className="flex items-center gap-2 font-medium text-ink-2">
			<BotAvatar kind={resolveBotAvatar(bot?.avatar, name)} size={24} />
			{t("memoryPage.author.bot", { name })}
		</span>
	);
}

/** 事实 / 判断；没标类型的（早期记录）写「没标类型 · 待核对」。 */
function Claim({ entry }: { entry: MemoryEntryView }) {
	const t = useT();
	if (entry.claim)
		return (
			<span className={`${TAG} ${CLAIM_TONE[entry.claim]}`}>{t(`memoryPage.claim.${entry.claim}`)}</span>
		);
	return (
		<span className={`${TAG} border-dashed border-ink-faint text-ink-dim`}>
			{t("memoryPage.claim.unset")}
			{entry.reviewAs === "judgment" ? ` · ${t("memoryPage.claim.reviewAsJudgment")}` : ""}
		</span>
	);
}

function EditForm({
	entry,
	busy,
	onSave,
	onCancel,
}: {
	entry: MemoryEntryView;
	busy: boolean;
	onSave: (patch: MemoryEditPatch) => void;
	onCancel: () => void;
}) {
	const t = useT();
	const id = useId();
	const [title, setTitle] = useState(entry.title);
	const [body, setBody] = useState(entry.body);
	const [claim, setClaim] = useState(entry.claim ?? entry.reviewAs);
	const submit = (event: FormEvent) => {
		event.preventDefault();
		onSave({ title: title.trim() || entry.title, body, claim });
	};
	return (
		<form
			className="mt-2 space-y-2"
			aria-label={t("memoryPage.editLabel", { title: entry.title })}
			onSubmit={submit}
		>
			<label className={labelClass} htmlFor={`${id}-title`}>
				{t("memoryPage.fieldTitle")}
			</label>
			<input
				id={`${id}-title`}
				className={inputClass}
				value={title}
				maxLength={160}
				onChange={(e) => setTitle(e.target.value)}
			/>
			<label className={labelClass} htmlFor={`${id}-body`}>
				{t("memoryPage.fieldBody")}
			</label>
			<textarea
				id={`${id}-body`}
				className={`${inputClass} min-h-20`}
				value={body}
				maxLength={20000}
				onChange={(e) => setBody(e.target.value)}
			/>
			<fieldset className="flex flex-wrap items-center gap-3 text-[12px] text-ink-2">
				<legend className="sr-only">{t("memoryPage.filter.claim")}</legend>
				{(["fact", "judgment"] as const).map((value) => (
					<label key={value} className="flex items-center gap-1">
						<input
							type="radio"
							name={`${id}-claim`}
							checked={claim === value}
							onChange={() => setClaim(value)}
						/>
						{t(`memoryPage.claim.${value}`)}
					</label>
				))}
				<span className="text-[11px] text-ink-faint">{t("memoryPage.editNote")}</span>
				<span className="ml-auto flex gap-2">
					<Button type="button" size="sm" variant="ghost" onClick={onCancel}>
						{t("memoryPage.cancel")}
					</Button>
					<Button type="submit" size="sm" variant="primary" disabled={busy}>
						{busy ? t("memoryPage.saving") : t("memoryPage.save")}
					</Button>
				</span>
			</fieldset>
		</form>
	);
}

/** 记忆页的一条：谁记的、事实还是判断、什么时候、提示标记、内容，以及改 / 删。 */
export function MemoryEntryItem({
	entry,
	bots,
	busy,
	onEdit,
	onDelete,
}: {
	entry: MemoryEntryView;
	bots: readonly BotSummary[];
	busy: boolean;
	onEdit: (patch: MemoryEditPatch) => Promise<boolean>;
	onDelete: () => void;
}) {
	const t = useT();
	const [editing, setEditing] = useState(false);
	return (
		<li
			className="rounded-xl border border-border/70 bg-surface/40 px-3 py-2 text-[12px]"
			aria-label={entry.title}
		>
			<div className="flex flex-wrap items-center gap-2">
				<Author entry={entry} bots={bots} />
				<span className="text-[11px] text-ink-faint">
					{entry.createdAt ? formatRunTime(entry.createdAt) : t("memoryPage.noTime")}
					{entry.kind === "file" ? ` · ${t("memoryPage.file")}` : ""}
				</span>
				<Claim entry={entry} />
				{entry.userEdited && (
					<span className={`${TAG} border-border text-ink-dim`}>{t("memoryPage.userEdited")}</span>
				)}
				{!editing && (
					<span className="ml-auto flex gap-1">
						<Button size="sm" variant="ghost" disabled={busy} onClick={() => setEditing(true)}>
							{t("memoryPage.edit")}
						</Button>
						<Button size="sm" variant="ghost" tone="danger" disabled={busy} onClick={onDelete}>
							{t("memoryPage.delete")}
						</Button>
					</span>
				)}
			</div>
			{entry.externallyModified && (
				<p
					className="mt-1 rounded-md border border-warn/50 bg-warn/5 px-2 py-1 text-[11px] text-warn"
					role="note"
				>
					{t("memoryPage.externallyModified")}
				</p>
			)}
			{editing ? (
				<EditForm
					entry={entry}
					busy={busy}
					onCancel={() => setEditing(false)}
					onSave={(patch) => void onEdit(patch).then((ok) => ok && setEditing(false))}
				/>
			) : (
				<>
					<p className="mt-1 font-medium text-ink">
						<BotText text={entry.title} oneLine limit={160} />
					</p>
					{entry.description && entry.description !== entry.title && (
						<p className="text-[11px] text-ink-dim">
							<BotText text={entry.description} oneLine limit={200} />
						</p>
					)}
					<p className="mt-0.5 text-ink-2">
						<BotText text={entry.body} />
					</p>
				</>
			)}
		</li>
	);
}
