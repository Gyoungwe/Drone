import type { BotSummary } from "@drone/shared";
import { Segmented, Select } from "../primitives";
import type { PlanRepeat } from "./manual-plans";

export type ScheduleCreateMode = "manual" | "bot";

export function ScheduleModePills(props: {
	isEn: boolean;
	mode: ScheduleCreateMode;
	onMode: (mode: ScheduleCreateMode) => void;
}) {
	return (
		<div className="v2-sch-mode-pills" data-testid="v2-schedule-mode-pills">
			<Segmented
				size="sm"
				label={props.isEn ? "Schedule type" : "日程类型"}
				value={props.mode}
				options={[
					{ value: "manual", label: props.isEn ? "Manual Plan" : "手动计划事项" },
					{ value: "bot", label: props.isEn ? "Assign Bot Task" : "添加 Bot 干活" },
				]}
				onChange={props.onMode}
			/>
		</div>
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
				<span className="v2-sch-label-text">
					{isEn ? "Date" : "日期"}
					<span className="v2-sch-req" aria-hidden="true">
						*
					</span>
				</span>
				<input
					type="date"
					className="v2-cap-field is-plain"
					required
					value={props.date}
					onChange={(e) => props.setDate(e.target.value)}
				/>
			</label>
			<label className="v2-cap-label">
				<span className="v2-sch-label-text">
					{isEn ? "Start Time" : "开始/触发时间"}
					<span className="v2-sch-req" aria-hidden="true">
						*
					</span>
				</span>
				<input
					type="time"
					className="v2-cap-field is-plain"
					required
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
			<div className="v2-cap-label">
				{isEn ? "Repeat" : "重复周期"}
				<Select
					label={isEn ? "Repeat" : "重复周期"}
					value={props.repeat}
					options={[
						...(props.allowOnce !== false ? [{ value: "once", label: isEn ? "Once" : "单次" }] : []),
						{ value: "daily", label: isEn ? "Daily" : "每天" },
						{ value: "weekly", label: isEn ? "Weekly" : "每周" },
					]}
					onChange={(val) => props.setRepeat(val as PlanRepeat)}
				/>
			</div>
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
				<span className="v2-sch-label-text">
					{isEn ? "Plan Title" : "计划标题"}
					<span className="v2-sch-req" aria-hidden="true">
						*
					</span>
				</span>
				<input
					className="v2-cap-field is-plain"
					required
					aria-required="true"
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
			<div className="v2-cap-label" data-testid="v2-schedule-bot-select">
				<span className="v2-sch-label-text">
					{isEn ? "Bot" : "执行 Bot"}
					<span className="v2-sch-req" aria-hidden="true">
						*
					</span>
				</span>
				<Select
					label={isEn ? "Bot" : "执行 Bot"}
					value={props.botId}
					options={props.bots.map((b) => ({ value: b.id, label: b.name }))}
					onChange={props.setBotId}
				/>
			</div>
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
				<span className="v2-sch-label-text">
					{isEn ? "Instructions" : "任务指令"}
					<span className="v2-sch-req" aria-hidden="true">
						*
					</span>
				</span>
				<textarea
					className="v2-cap-field is-plain v2-sch-textarea"
					required
					aria-required="true"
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
