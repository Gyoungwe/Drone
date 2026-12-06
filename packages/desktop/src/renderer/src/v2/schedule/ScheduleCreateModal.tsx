import { BOT_WEEKDAYS, type BotScheduleEntry, type BotSummary } from "@drone/shared";
import { useEffect, useId, useRef, useState } from "react";
import { cleanSchedule } from "../../components/bots/BotScheduleEditor";
import { useI18nStore } from "../../i18n";
import { useSessionsStore } from "../../stores/sessions";
import {
	addMinutesToTime,
	type ManualSchedulePlan,
	type PlanRepeat,
	parseDateKey,
	toDateKey,
	useManualPlansStore,
} from "./manual-plans";
import { reportScheduleFailure, saveSchedule } from "./schedule-actions";

export type ScheduleCreateMode = "manual" | "bot";

export interface ScheduleCreateModalProps {
	initialDay: number;
	initialStartTime?: string;
	editingPlan?: ManualSchedulePlan | null;
	bots: readonly BotSummary[];
	onClose: () => void;
}

/** 原生 <dialog closedby="any"> 日程快速新建弹窗：支持「手动计划事项」与「添加 Bot 干活」双模式。 */
export function ScheduleCreateModal({
	initialDay,
	initialStartTime = "09:00",
	editingPlan = null,
	bots,
	onClose,
}: ScheduleCreateModalProps) {
	const isEn = useI18nStore((s) => s.language === "en");
	const sessionCwd = useSessionsStore((s) => s.cwd) ?? "";
	const titleId = useId();
	const dialogRef = useRef<HTMLDialogElement | null>(null);

	const [mode, setMode] = useState<ScheduleCreateMode>("manual");
	const [date, setDate] = useState(() => editingPlan?.date ?? toDateKey(initialDay));
	const [startTime, setStartTime] = useState(() => editingPlan?.startTime ?? initialStartTime);
	const [endTime, setEndTime] = useState(
		() => editingPlan?.endTime ?? addMinutesToTime(editingPlan?.startTime ?? initialStartTime, 60),
	);
	const [repeat, setRepeat] = useState<PlanRepeat>(() => editingPlan?.repeat ?? "once");

	// 手动计划字段
	const [title, setTitle] = useState(() => editingPlan?.title ?? "");
	const [note, setNote] = useState(() => editingPlan?.note ?? "");
	const [tag, setTag] = useState(() => editingPlan?.tag ?? "");

	// Bot 干活字段
	const [botId, setBotId] = useState(() => bots[0]?.id ?? "");
	const [botName, setBotName] = useState("");
	const [botTask, setBotTask] = useState("");
	const [workspace, setWorkspace] = useState(sessionCwd);
	const [busy, setBusy] = useState(false);

	useEffect(() => {
		const el = dialogRef.current;
		if (el && !el.open && typeof el.showModal === "function") el.showModal();
	}, []);

	const onStartChange = (nextStart: string) => {
		setStartTime(nextStart);
		if (!endTime || endTime <= nextStart) {
			setEndTime(addMinutesToTime(nextStart, 60));
		}
	};

	const canSubmit = mode === "manual" ? title.trim().length > 0 : Boolean(botId) && botTask.trim().length > 0;

	const handleSubmit = async (e: React.FormEvent) => {
		e.preventDefault();
		if (busy || !canSubmit) return;
		const store = useManualPlansStore.getState();

		if (mode === "manual") {
			const payload = {
				title: title.trim(),
				date,
				startTime,
				endTime: endTime.trim() || undefined,
				repeat,
				note: note.trim(),
				tag: tag.trim(),
			};
			if (editingPlan) store.updatePlan(editingPlan.id, payload);
			else store.addPlan(payload);
			onClose();
			return;
		}

		setBusy(true);
		try {
			const d = new Date(parseDateKey(date));
			const weekday = BOT_WEEKDAYS[(d.getDay() + 6) % 7] ?? "mon";
			const name = botName.trim() || botTask.trim().slice(0, 24);
			const entry: BotScheduleEntry = cleanSchedule({
				name,
				task: botTask.trim(),
				frequency: repeat === "daily" ? "daily" : "weekly",
				...(repeat === "daily" ? {} : { weekdays: [weekday] }),
				time: startTime,
				enabled: true,
				...(workspace.trim() ? { project: workspace.trim() } : {}),
			});
			await saveSchedule(null, botId, entry);
			if (endTime.trim()) store.setBotEndTime(botId, entry.name, endTime.trim());
			onClose();
		} catch (err) {
			reportScheduleFailure(err);
		} finally {
			setBusy(false);
		}
	};

	return (
		<dialog
			ref={dialogRef}
			closedby="any"
			aria-labelledby={titleId}
			className="v2-sch-dialog"
			data-testid="v2-schedule-create-modal"
			onClose={onClose}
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
						onClick={onClose}
						aria-label={isEn ? "Close" : "关闭"}
					>
						×
					</button>
				</div>

				<div className="v2-sch-dialog-body">
					{!editingPlan && (
						<fieldset
							className="v2-sch-mode-pills"
							aria-label={isEn ? "Schedule type" : "日程类型"}
							data-testid="v2-schedule-mode-pills"
						>
							<button
								type="button"
								className="v2-sch-mode-pill"
								aria-pressed={mode === "manual"}
								onClick={() => setMode("manual")}
								data-testid="v2-schedule-mode-manual"
							>
								{isEn ? "Manual Plan" : "手动计划事项"}
							</button>
							<button
								type="button"
								className="v2-sch-mode-pill"
								aria-pressed={mode === "bot"}
								onClick={() => setMode("bot")}
								data-testid="v2-schedule-mode-bot"
							>
								{isEn ? "Assign Bot Task" : "添加 Bot 干活"}
							</button>
						</fieldset>
					)}

					<div className="v2-sch-time-grid">
						<label className="v2-cap-label">
							{isEn ? "Date" : "日期"}
							<input
								type="date"
								className="v2-cap-field is-plain"
								value={date}
								onChange={(e) => setDate(e.target.value)}
							/>
						</label>
						<label className="v2-cap-label">
							{isEn ? "Start Time" : "开始/触发时间"}
							<input
								type="time"
								className="v2-cap-field is-plain"
								value={startTime}
								onChange={(e) => onStartChange(e.target.value)}
								data-testid="v2-schedule-start-time"
							/>
						</label>
						<label className="v2-cap-label">
							{isEn ? "End Time" : "结束时间"}
							<input
								type="time"
								className="v2-cap-field is-plain"
								value={endTime}
								onChange={(e) => setEndTime(e.target.value)}
								data-testid="v2-schedule-end-time"
							/>
						</label>
						<label className="v2-cap-label">
							{isEn ? "Repeat" : "重复周期"}
							<select
								className="v2-cap-field is-plain"
								value={repeat}
								onChange={(e) => setRepeat(e.target.value as PlanRepeat)}
							>
								<option value="once">{isEn ? "Once" : "单次"}</option>
								<option value="daily">{isEn ? "Daily" : "每天"}</option>
								<option value="weekly">{isEn ? "Weekly" : "每周"}</option>
							</select>
						</label>
					</div>

					{mode === "manual" ? (
						<>
							<label className="v2-cap-label">
								{isEn ? "Plan Title" : "计划标题"}
								<input
									className="v2-cap-field is-plain"
									value={title}
									maxLength={100}
									placeholder={
										isEn ? "e.g. Review RNA-seq QC figures" : "例如：复核 RNA-seq 质控图与组会材料"
									}
									onChange={(e) => setTitle(e.target.value)}
									data-testid="v2-schedule-manual-title"
								/>
							</label>
							<label className="v2-cap-label">
								{isEn ? "Topic / Project Tag" : "所属课题标签"}
								<input
									className="v2-cap-field is-plain"
									value={tag}
									maxLength={40}
									placeholder={isEn ? "e.g. Transcriptomics" : "例如：转录组 / 论文修改"}
									onChange={(e) => setTag(e.target.value)}
								/>
							</label>
							<label className="v2-cap-label">
								{isEn ? "Notes" : "备注说明"}
								<textarea
									className="v2-cap-field is-plain v2-sch-textarea"
									value={note}
									maxLength={1000}
									placeholder={isEn ? "Key deliverables or checklist…" : "补充步骤、参考链接或待核对要点…"}
									onChange={(e) => setNote(e.target.value)}
								/>
							</label>
						</>
					) : (
						<>
							<label className="v2-cap-label">
								{isEn ? "Bot" : "执行 Bot"}
								<select
									className="v2-cap-field is-plain"
									value={botId}
									onChange={(e) => setBotId(e.target.value)}
									data-testid="v2-schedule-bot-select"
								>
									{bots.map((b) => (
										<option key={b.id} value={b.id}>
											{b.name}
										</option>
									))}
								</select>
							</label>
							<label className="v2-cap-label">
								{isEn ? "Task Name" : "日程名称"}
								<input
									className="v2-cap-field is-plain"
									value={botName}
									maxLength={80}
									placeholder={isEn ? "e.g. Morning literature scan" : "例如：晨间文献巡检"}
									onChange={(e) => setBotName(e.target.value)}
								/>
							</label>
							<label className="v2-cap-label">
								{isEn ? "Instructions" : "任务指令"}
								<textarea
									className="v2-cap-field is-plain v2-sch-textarea"
									value={botTask}
									maxLength={2000}
									placeholder={
										isEn ? "Describe what the bot should execute…" : "写清楚要 Bot 执行的任务与输出格式…"
									}
									onChange={(e) => setBotTask(e.target.value)}
									data-testid="v2-schedule-bot-task"
								/>
							</label>
							<label className="v2-cap-label">
								{isEn ? "Target Workspace (optional)" : "目标工作区（可选）"}
								<input
									className="v2-cap-field is-plain"
									value={workspace}
									placeholder={isEn ? "/path/to/project" : "留空使用默认目录，或填项目路径"}
									onChange={(e) => setWorkspace(e.target.value)}
								/>
							</label>
						</>
					)}
				</div>

				<div className="v2-sch-dialog-foot">
					<button type="button" className="v2-cap-btn is-small" onClick={onClose}>
						{isEn ? "Cancel" : "取消"}
					</button>
					<button
						type="submit"
						className="v2-cap-btn is-small is-primary"
						disabled={busy || !canSubmit}
						data-testid="v2-schedule-create-submit"
					>
						{busy
							? isEn
								? "Saving…"
								: "保存中…"
							: editingPlan
								? isEn
									? "Save Changes"
									: "保存修改"
								: mode === "manual"
									? isEn
										? "Add Plan"
										: "保存计划"
									: isEn
										? "Create Bot Schedule"
										: "创建 Bot 日程"}
					</button>
				</div>
			</form>
		</dialog>
	);
}
