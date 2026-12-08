import { BOT_WEEKDAYS, type BotScheduleEntry, type BotSummary } from "@drone/shared";
import { useState } from "react";
import { cleanSchedule, scheduleValid } from "../../components/bots/BotScheduleEditor";
import { EditorialModal } from "../../components/ui/EditorialModal";
import { useI18nStore, useT } from "../../i18n";
import { askConfirm } from "../confirm-store";
import { BotPicker, RhythmFields, WhereFields } from "./ScheduleFields";
import { removeSchedule, reportScheduleFailure, saveSchedule } from "./schedule-actions";
import type { ScheduleItem } from "./schedule-model";

/** 打开编辑器：编辑某条，或新建（可带月历上选中的那天）。 */
export type EditorTarget = { kind: "edit"; item: ScheduleItem } | { kind: "create"; day?: number };

/** 新建的起稿：从某天新建 = 每周那天；否则每天。时刻都是 08:30。 */
export function draftFor(target: EditorTarget): BotScheduleEntry {
	if (target.kind === "edit") return target.item.entry;
	const base: BotScheduleEntry = { name: "", task: "", frequency: "daily", time: "08:30", enabled: true };
	if (target.day === undefined) return base;
	const weekday = BOT_WEEKDAYS[(new Date(target.day).getDay() + 6) % 7] ?? "mon";
	return { ...base, frequency: "weekly", weekdays: [weekday] };
}

function useEditor(target: EditorTarget, bots: readonly BotSummary[], onClose: () => void) {
	const [botId, setBotId] = useState(target.kind === "edit" ? target.item.botId : (bots[0]?.id ?? ""));
	const [entry, setEntry] = useState<BotScheduleEntry>(() => draftFor(target));
	const [busy, setBusy] = useState(false);
	const original = target.kind === "edit" ? target.item : null;
	const run = (work: () => Promise<void>) => {
		setBusy(true);
		work()
			.then(onClose)
			.catch(reportScheduleFailure)
			.finally(() => setBusy(false));
	};
	const save = () => {
		if (busy || !botId || !scheduleValid(entry)) return;
		run(() => saveSchedule(original, botId, cleanSchedule(entry)));
	};
	return {
		botId,
		setBotId,
		entry,
		patch: (next: Partial<BotScheduleEntry>) => setEntry((prev) => ({ ...prev, ...next })),
		busy,
		run,
		save,
		original,
	};
}

function editorDisabledReason(botId: string, entry: BotScheduleEntry, isEn: boolean): string | null {
	const missing: string[] = [];
	if (!botId) missing.push(isEn ? "bot" : "执行 Bot");
	if (!entry.name.trim()) missing.push(isEn ? "schedule name" : "日程名称");
	if (!entry.task.trim()) missing.push(isEn ? "task instructions" : "任务指令");
	if (!/^\d{2}:\d{2}$/u.test(entry.time)) missing.push(isEn ? "trigger time" : "触发时间");
	if (entry.frequency === "weekly" && !(entry.weekdays && entry.weekdays.length > 0)) {
		missing.push(isEn ? "weekdays" : "执行星期");
	}
	if (missing.length === 0) return null;
	return isEn ? `Please enter ${missing.join(", ")}` : `请填写${missing.join("与")}`;
}

function ScheduleEditorBody({
	bots,
	botId,
	setBotId,
	entry,
	patch,
	botName,
}: {
	bots: readonly BotSummary[];
	botId: string;
	setBotId: (id: string) => void;
	entry: BotScheduleEntry;
	patch: (next: Partial<BotScheduleEntry>) => void;
	botName: string;
}) {
	const t = useT();
	return (
		<div className="v2-cap-form" data-testid="v2-schedule-editor">
			<BotPicker bots={bots} value={botId} onChange={setBotId} />
			<label className="v2-cap-label">
				<span className="v2-sch-label-text">
					{t("schedule.v2.editor.name")}
					<span className="v2-sch-req" aria-hidden="true">
						*
					</span>
				</span>
				<input
					className="v2-cap-field is-plain"
					required
					aria-required="true"
					value={entry.name}
					maxLength={80}
					placeholder={t("schedule.v2.editor.namePlaceholder")}
					onChange={(e) => patch({ name: e.target.value })}
				/>
			</label>
			<RhythmFields entry={entry} onChange={patch} />
			<WhereFields entry={entry} onChange={patch} />
			<label className="v2-cap-label">
				<span className="v2-sch-label-text">
					{t("schedule.v2.editor.task")}
					<span className="v2-sch-req" aria-hidden="true">
						*
					</span>
				</span>
				<textarea
					className="v2-cap-field is-plain v2-sch-textarea"
					required
					aria-required="true"
					value={entry.task}
					maxLength={2000}
					placeholder={t("schedule.v2.editor.taskPlaceholder")}
					onChange={(e) => patch({ task: e.target.value })}
				/>
			</label>
			{botName && <p className="v2-cap-note">{t("schedule.v2.editor.tools", { bot: botName })}</p>}
		</div>
	);
}

/** 新建 / 编辑日程（弹窗卡片模板）：执行 bot、名称、节奏、项目、要做的事；工具沿用该 bot 当前挂载的能力。 */
export function ScheduleEditor({
	target,
	bots,
	onClose,
}: {
	target: EditorTarget;
	bots: readonly BotSummary[];
	onClose: () => void;
}) {
	const t = useT();
	const isEn = useI18nStore((s) => s.language === "en");
	const ed = useEditor(target, bots, onClose);
	const botName = bots.find((bot) => bot.id === ed.botId)?.name ?? "";
	const disableReason = editorDisabledReason(ed.botId, ed.entry, isEn);
	const remove = async () => {
		const item = ed.original;
		if (!item) return;
		const ok = await askConfirm({
			title: t("schedule.v2.confirmRemove", { name: item.entry.name }),
			body: t("schedule.v2.confirmRemoveBody", { bot: item.bot.name }),
			confirmLabel: t("schedule.v2.editor.remove"),
			danger: true,
		});
		if (ok) ed.run(() => removeSchedule(item));
	};
	return (
		<EditorialModal
			open
			size="lg"
			title={t(ed.original ? "schedule.v2.editor.editTitle" : "schedule.v2.editor.createTitle")}
			subtitle={t("schedule.v2.editor.subtitle")}
			footerHint={t("schedule.v2.editor.hint")}
			onClose={onClose}
			onSubmit={ed.save}
			footer={
				ed.original || (!ed.busy && disableReason) ? (
					<>
						{ed.original && (
							<button
								type="button"
								className="v2-cap-danger"
								disabled={ed.busy}
								onClick={() => void remove()}
							>
								{t("schedule.v2.editor.remove")}
							</button>
						)}
						{!ed.busy && disableReason && (
							<span
								className="v2-sch-submit-reason"
								role="status"
								aria-live="polite"
								data-testid="v2-schedule-editor-reason"
							>
								{disableReason}
							</span>
						)}
					</>
				) : undefined
			}
			actions={[
				{ label: t("common.cancel"), variant: "secondary", onClick: onClose },
				{
					label: t(ed.original ? "schedule.v2.editor.save" : "schedule.v2.editor.createButton"),
					variant: "primary",
					type: "submit",
					disabled: ed.busy || !ed.botId || !scheduleValid(ed.entry),
					onClick: ed.save,
				},
			]}
		>
			<ScheduleEditorBody
				bots={bots}
				botId={ed.botId}
				setBotId={ed.setBotId}
				entry={ed.entry}
				patch={ed.patch}
				botName={botName}
			/>
		</EditorialModal>
	);
}
