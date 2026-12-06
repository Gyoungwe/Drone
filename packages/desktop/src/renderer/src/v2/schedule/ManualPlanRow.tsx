import { useI18nStore } from "../../i18n";
import type { ManualSchedulePlan } from "./manual-plans";

export interface ManualPlanRowProps {
	plan: ManualSchedulePlan;
	onToggleDone: () => void;
	onEdit: () => void;
	onDelete: () => void;
}

/** 选中日详情列表中的手动计划事项行：支持勾选完成、时间区间、课题标签、编辑与删除。 */
export function ManualPlanRow({ plan, onToggleDone, onEdit, onDelete }: ManualPlanRowProps) {
	const isEn = useI18nStore((s) => s.language === "en");
	const timeRange = plan.endTime ? `${plan.startTime}–${plan.endTime}` : plan.startTime;
	return (
		<div
			className={`v2-cap-row is-top v2-sch-manual-row${plan.done ? " is-done" : ""}`}
			data-testid="v2-schedule-manual-row"
		>
			<input
				type="checkbox"
				className="v2-sch-manual-check"
				checked={plan.done}
				aria-label={isEn ? `Mark ${plan.title} done` : `勾选完成 ${plan.title}`}
				onChange={onToggleDone}
			/>
			<div className="v2-cap-main">
				<div className="v2-sch-manual-head">
					<span className="v2-sch-chip tabular-nums">{timeRange}</span>
					<strong className="v2-sch-manual-title">{plan.title}</strong>
					{plan.tag && <span className="v2-sch-chip">{plan.tag}</span>}
					<span className="v2-sch-tag">{isEn ? "Manual Plan" : "手动计划"}</span>
				</div>
				{plan.note && <p className="v2-sch-task">{plan.note}</p>}
			</div>
			<div className="v2-sch-manual-actions">
				<button type="button" className="v2-cap-btn is-small" onClick={onEdit}>
					{isEn ? "Edit" : "编辑"}
				</button>
				<button type="button" className="v2-cap-btn is-small" onClick={onDelete}>
					{isEn ? "Delete" : "删除"}
				</button>
			</div>
		</div>
	);
}
