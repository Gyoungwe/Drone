import { BOT_WEEKDAYS, type BotScheduleEntry, type BotSummary } from "@drone/shared";
import { useEffect, useId, useRef, useState } from "react";
import { cleanSchedule } from "../../components/bots/BotScheduleEditor";
import { useI18nStore } from "../../i18n";
import { useSessionsStore } from "../../stores/sessions";
import {
	addMinutesToTime,
	isValidDateKey,
	type ManualSchedulePlan,
	type PlanRepeat,
	parseDateKey,
	toDateKey,
	useManualPlansStore,
} from "./manual-plans";
import {
	BotTaskFields,
	ManualPlanFields,
	type ScheduleCreateMode,
	ScheduleModePills,
	ScheduleTimeFields,
} from "./ScheduleCreateFields";
import { reportScheduleFailure, saveSchedule } from "./schedule-actions";

export type { ScheduleCreateMode };

export interface ScheduleCreateModalProps {
	initialDay: number;
	initialStartTime?: string;
	editingPlan?: ManualSchedulePlan | null;
	bots: readonly BotSummary[];
	onClose: () => void;
}

interface FormState {
	mode: ScheduleCreateMode;
	date: string;
	startTime: string;
	endTime: string;
	repeat: PlanRepeat;
	title: string;
	note: string;
	tag: string;
	botId: string;
	botName: string;
	botTask: string;
	workspace: string;
}

async function submitScheduleForm(
	form: FormState,
	editingPlan: ManualSchedulePlan | null | undefined,
	onClose: () => void,
): Promise<void> {
	const store = useManualPlansStore.getState();
	if (form.mode === "manual") {
		const payload = {
			title: form.title.trim(),
			date: form.date,
			startTime: form.startTime,
			endTime: form.endTime.trim() || undefined,
			repeat: form.repeat,
			note: form.note.trim(),
			tag: form.tag.trim(),
		};
		if (editingPlan) store.updatePlan(editingPlan.id, payload);
		else store.addPlan(payload);
		onClose();
		return;
	}
	const d = new Date(parseDateKey(form.date));
	const weekday = BOT_WEEKDAYS[(d.getDay() + 6) % 7] ?? "mon";
	const entry: BotScheduleEntry = cleanSchedule({
		name: form.botName.trim() || form.botTask.trim().slice(0, 24),
		task: form.botTask.trim(),
		frequency: form.repeat === "daily" ? "daily" : "weekly",
		...(form.repeat === "daily" ? {} : { weekdays: [weekday] }),
		time: form.startTime,
		enabled: true,
		...(form.workspace.trim() ? { project: form.workspace.trim() } : {}),
	});
	await saveSchedule(null, form.botId, entry);
	if (form.endTime.trim()) store.setBotEndTime(form.botId, entry.name, form.endTime.trim());
	onClose();
}

function useScheduleCreateForm(props: ScheduleCreateModalProps) {
	const sessionCwd = useSessionsStore((s) => s.cwd) ?? "";
	const initialStart = props.editingPlan?.startTime ?? props.initialStartTime ?? "09:00";
	const [form, setForm] = useState<FormState>(() => ({
		mode: "manual",
		date: props.editingPlan?.date ?? toDateKey(props.initialDay),
		startTime: initialStart,
		endTime: props.editingPlan?.endTime ?? addMinutesToTime(initialStart, 60),
		repeat: props.editingPlan?.repeat ?? "once",
		title: props.editingPlan?.title ?? "",
		note: props.editingPlan?.note ?? "",
		tag: props.editingPlan?.tag ?? "",
		botId: props.bots[0]?.id ?? "",
		botName: "",
		botTask: "",
		workspace: sessionCwd,
	}));
	const [busy, setBusy] = useState(false);
	const setField = <K extends keyof FormState>(key: K, value: FormState[K]) =>
		setForm((prev) => ({ ...prev, [key]: value }));
	const onStartChange = (nextStart: string) =>
		setForm((prev) => ({
			...prev,
			startTime: nextStart,
			endTime: !prev.endTime || prev.endTime <= nextStart ? addMinutesToTime(nextStart, 60) : prev.endTime,
		}));
	const onModeChange = (nextMode: ScheduleCreateMode) =>
		setForm((prev) => ({
			...prev,
			mode: nextMode,
			repeat: nextMode === "bot" && prev.repeat === "once" ? "weekly" : prev.repeat,
		}));
	const timeValid =
		isValidDateKey(form.date) &&
		/^\d{2}:\d{2}$/u.test(form.startTime) &&
		(!form.endTime.trim() || (/^\d{2}:\d{2}$/u.test(form.endTime) && form.endTime > form.startTime));
	const canSubmit =
		timeValid &&
		(form.mode === "manual"
			? form.title.trim().length > 0
			: Boolean(form.botId) && form.botTask.trim().length > 0);

	const handleSubmit = async (e: React.FormEvent) => {
		e.preventDefault();
		if (busy || !canSubmit) return;
		setBusy(true);
		try {
			await submitScheduleForm(form, props.editingPlan, props.onClose);
		} catch (err) {
			reportScheduleFailure(err);
		} finally {
			setBusy(false);
		}
	};
	return { form, setField, onStartChange, onModeChange, busy, canSubmit, handleSubmit };
}

function scheduleSubmitLabel(
	isEn: boolean,
	busy: boolean,
	editing: boolean,
	mode: ScheduleCreateMode,
): string {
	if (busy) return isEn ? "Saving…" : "保存中…";
	if (editing) return isEn ? "Save Changes" : "保存修改";
	if (mode === "manual") return isEn ? "Add Plan" : "保存计划";
	return isEn ? "Create Bot Schedule" : "创建 Bot 日程";
}

function ScheduleCreateBody(props: {
	isEn: boolean;
	editingPlan: ManualSchedulePlan | null;
	bots: readonly BotSummary[];
	form: FormState;
	setField: <K extends keyof FormState>(key: K, value: FormState[K]) => void;
	onStartChange: (v: string) => void;
	onModeChange: (v: ScheduleCreateMode) => void;
}) {
	const { isEn, editingPlan, bots, form, setField, onStartChange, onModeChange } = props;
	return (
		<div className="v2-sch-dialog-body">
			{!editingPlan && <ScheduleModePills isEn={isEn} mode={form.mode} onMode={onModeChange} />}
			<ScheduleTimeFields
				isEn={isEn}
				allowOnce={form.mode === "manual"}
				date={form.date}
				setDate={(v) => setField("date", v)}
				startTime={form.startTime}
				onStartChange={onStartChange}
				endTime={form.endTime}
				setEndTime={(v) => setField("endTime", v)}
				repeat={form.repeat}
				setRepeat={(v) => setField("repeat", v)}
			/>
			{form.mode === "manual" ? (
				<ManualPlanFields
					isEn={isEn}
					title={form.title}
					setTitle={(v) => setField("title", v)}
					tag={form.tag}
					setTag={(v) => setField("tag", v)}
					note={form.note}
					setNote={(v) => setField("note", v)}
				/>
			) : (
				<BotTaskFields
					isEn={isEn}
					bots={bots}
					botId={form.botId}
					setBotId={(v) => setField("botId", v)}
					botName={form.botName}
					setBotName={(v) => setField("botName", v)}
					botTask={form.botTask}
					setBotTask={(v) => setField("botTask", v)}
					workspace={form.workspace}
					setWorkspace={(v) => setField("workspace", v)}
				/>
			)}
		</div>
	);
}

/** 原生 <dialog closedby="any"> 日程快速新建弹窗：支持「手动计划事项」与「添加 Bot 干活」双模式。 */
export function ScheduleCreateModal(props: ScheduleCreateModalProps) {
	const { editingPlan = null, bots, onClose } = props;
	const isEn = useI18nStore((s) => s.language === "en");
	const titleId = useId();
	const dialogRef = useRef<HTMLDialogElement | null>(null);
	const { form, setField, onStartChange, onModeChange, busy, canSubmit, handleSubmit } =
		useScheduleCreateForm(props);
	useEffect(() => {
		const el = dialogRef.current;
		if (el && !el.open && typeof el.showModal === "function") el.showModal();
	}, []);
	const submitText = scheduleSubmitLabel(isEn, busy, Boolean(editingPlan), form.mode);
	return (
		<dialog
			ref={dialogRef}
			closedby={busy ? "none" : "any"}
			aria-labelledby={titleId}
			className="v2-sch-dialog"
			data-testid="v2-schedule-create-modal"
			onClose={() => {
				if (!busy) onClose();
			}}
		>
			<form onSubmit={(e) => void handleSubmit(e)}>
				<div className="v2-sch-dialog-head">
					<h2 id={titleId} className="v2-sch-dialog-title">
						{editingPlan
							? isEn
								? "Edit Manual Plan"
								: "编辑计划事项"
							: isEn
								? "New Schedule Item"
								: "新建日程"}
					</h2>
					<button
						type="button"
						className="v2-cap-btn is-small"
						disabled={busy}
						onClick={onClose}
						aria-label={isEn ? "Close" : "关闭"}
					>
						×
					</button>
				</div>
				<ScheduleCreateBody
					isEn={isEn}
					editingPlan={editingPlan}
					bots={bots}
					form={form}
					setField={setField}
					onStartChange={onStartChange}
					onModeChange={onModeChange}
				/>
				<div className="v2-sch-dialog-foot">
					<button type="button" className="v2-cap-btn is-small" disabled={busy} onClick={onClose}>
						{isEn ? "Cancel" : "取消"}
					</button>
					<button
						type="submit"
						className="v2-cap-btn is-small is-primary"
						disabled={busy || !canSubmit}
						data-testid="v2-schedule-create-submit"
					>
						{submitText}
					</button>
				</div>
			</form>
		</dialog>
	);
}
