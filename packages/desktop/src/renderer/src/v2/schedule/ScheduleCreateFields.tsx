import type { BotSummary } from "@drone/shared";
import type { PlanRepeat } from "./manual-plans";

export type ScheduleCreateMode = "manual" | "bot";

export function ScheduleModePills(props: {
	isEn: boolean;
	mode: ScheduleCreateMode;
	onMode: (mode: ScheduleCreateMode) => void;
}) {
	return (
		<fieldset
			className="v2-sch-mode-pills"
			aria-label={props.isEn ? "Schedule type" : "日程类型"}
			data-testid="v2-schedule-mode-pills"
		>
			<button
				type="button"
				className="v2-sch-mode-pill"
				aria-pressed={props.mode === "manual"}
				onClick={() => props.onMode("manual")}
				data-testid="v2-schedule-mode-manual"
			>
				{props.isEn ? "Manual Plan" : "手动计划事项"}
			</button>
			<button
				type="button"
				className="v2-sch-mode-pill"
				aria-pressed={props.mode === "bot"}
				onClick={() => props.onMode("bot")}
				data-testid="v2-schedule-mode-bot"
			>
				{props.isEn ? "Assign Bot Task" : "添加 Bot 干活"}
			</button>
		</fieldset>
	);
}

export function ScheduleTimeFields(props: {
	isEn: boolean;
	allowOnce?: boolean;
	date: string;
	setDate: (v: string) => void;
	startTime: string;
	onStartChange: (v: string) => void;
	endTime: string;
	setEndTime: (v: string) => void;
	repeat: PlanRepeat;
	setRepeat: (v: PlanRepeat) => void;
}) {
	const { isEn } = props;
	return (
		<div className="v2-sch-time-grid">
			<label className="v2-cap-label">
				{isEn ? "Date" : "日期"}
				<input
					type="date"
					className="v2-cap-field is-plain"
					value={props.date}
					onChange={(e) => props.setDate(e.target.value)}
				/>
			</label>
			<label className="v2-cap-label">
				{isEn ? "Start Time" : "开始/触发时间"}
				<input
					type="time"
					className="v2-cap-field is-plain"
					value={props.startTime}
					onChange={(e) => props.onStartChange(e.target.value)}
					data-testid="v2-schedule-start-time"
				/>
			</label>
			<label className="v2-cap-label">
				{isEn ? "End Time" : "结束时间"}
				<input
					type="time"
					className="v2-cap-field is-plain"
					value={props.endTime}
					onChange={(e) => props.setEndTime(e.target.value)}
					data-testid="v2-schedule-end-time"
				/>
			</label>
			<label className="v2-cap-label">
				{isEn ? "Repeat" : "重复周期"}
				<select
					className="v2-cap-field is-plain"
					value={props.repeat}
					onChange={(e) => props.setRepeat(e.target.value as PlanRepeat)}
				>
					{props.allowOnce !== false && <option value="once">{isEn ? "Once" : "单次"}</option>}
					<option value="daily">{isEn ? "Daily" : "每天"}</option>
					<option value="weekly">{isEn ? "Weekly" : "每周"}</option>
				</select>
			</label>
		</div>
	);
}

export function ManualPlanFields(props: {
	isEn: boolean;
	title: string;
	setTitle: (v: string) => void;
	tag: string;
	setTag: (v: string) => void;
	note: string;
	setNote: (v: string) => void;
}) {
	const { isEn } = props;
	return (
		<>
			<label className="v2-cap-label">
				{isEn ? "Plan Title" : "计划标题"}
				<input
					className="v2-cap-field is-plain"
					value={props.title}
					maxLength={100}
					placeholder={isEn ? "e.g. Review RNA-seq QC figures" : "例如：复核 RNA-seq 质控图与组会材料"}
					onChange={(e) => props.setTitle(e.target.value)}
					data-testid="v2-schedule-manual-title"
				/>
			</label>
			<label className="v2-cap-label">
				{isEn ? "Topic / Project Tag" : "所属课题标签"}
				<input
					className="v2-cap-field is-plain"
					value={props.tag}
					maxLength={40}
					placeholder={isEn ? "e.g. Transcriptomics" : "例如：转录组 / 论文修改"}
					onChange={(e) => props.setTag(e.target.value)}
				/>
			</label>
			<label className="v2-cap-label">
				{isEn ? "Notes" : "备注说明"}
				<textarea
					className="v2-cap-field is-plain v2-sch-textarea"
					value={props.note}
					maxLength={1000}
					placeholder={isEn ? "Key deliverables or checklist…" : "补充步骤、参考链接或待核对要点…"}
					onChange={(e) => props.setNote(e.target.value)}
				/>
			</label>
		</>
	);
}

export function BotTaskFields(props: {
	isEn: boolean;
	bots: readonly BotSummary[];
	botId: string;
	setBotId: (v: string) => void;
	botName: string;
	setBotName: (v: string) => void;
	botTask: string;
	setBotTask: (v: string) => void;
	workspace: string;
	setWorkspace: (v: string) => void;
}) {
	const { isEn } = props;
	return (
		<>
			<label className="v2-cap-label">
				{isEn ? "Bot" : "执行 Bot"}
				<select
					className="v2-cap-field is-plain"
					value={props.botId}
					onChange={(e) => props.setBotId(e.target.value)}
					data-testid="v2-schedule-bot-select"
				>
					{props.bots.map((b) => (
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
					value={props.botName}
					maxLength={80}
					placeholder={isEn ? "e.g. Morning literature scan" : "例如：晨间文献巡检"}
					onChange={(e) => props.setBotName(e.target.value)}
				/>
			</label>
			<label className="v2-cap-label">
				{isEn ? "Instructions" : "任务指令"}
				<textarea
					className="v2-cap-field is-plain v2-sch-textarea"
					value={props.botTask}
					maxLength={2000}
					placeholder={isEn ? "Describe what the bot should execute…" : "写清楚要 Bot 执行的任务与输出格式…"}
					onChange={(e) => props.setBotTask(e.target.value)}
					data-testid="v2-schedule-bot-task"
				/>
			</label>
			<label className="v2-cap-label">
				{isEn ? "Target Workspace (optional)" : "目标工作区（可选）"}
				<input
					className="v2-cap-field is-plain"
					value={props.workspace}
					placeholder={isEn ? "/path/to/project" : "留空使用默认目录，或填项目路径"}
					onChange={(e) => props.setWorkspace(e.target.value)}
				/>
			</label>
		</>
	);
}
