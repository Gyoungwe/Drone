import type { WaitRecord } from "@drone/shared";
import { useState } from "react";
import { EditorialModal } from "../../components/ui/EditorialModal";
import { useT } from "../../i18n";
import { extractWaitTitle } from "./WaitEventCard";

function toLocalDateTimeInput(iso?: string): string {
	const ms = iso ? Date.parse(iso) : Number.NaN;
	const d = Number.isFinite(ms) ? new Date(ms) : new Date(Date.now() + 60 * 60 * 1000);
	const pad = (n: number) => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/**
 * 修改一次性定时或事件等待的触发时间弹窗（复用 EditorialModal 共用模板）。
 */
export function RescheduleWaitModal({
	wait,
	busy,
	onClose,
	onSave,
}: {
	wait: WaitRecord;
	busy: boolean;
	onClose: () => void;
	onSave: (waitId: string, deadlineAtIso: string) => void;
}) {
	const t = useT();
	const [value, setValue] = useState(() => toLocalDateTimeInput(wait.deadlineAt));
	const parsed = value ? Date.parse(value) : Number.NaN;
	const valid = Number.isFinite(parsed) && parsed > Date.now();
	const { title } = extractWaitTitle(wait.prompt);

	const submit = () => {
		if (!valid || busy) return;
		onSave(wait.id, new Date(parsed).toISOString());
	};

	return (
		<EditorialModal
			open
			title={t("schedule.v2.waitRescheduleTitle")}
			subtitle={t("schedule.v2.waitRescheduleSubtitle")}
			onClose={onClose}
			onSubmit={submit}
			actions={[
				{ label: t("common.cancel"), variant: "secondary", onClick: onClose },
				{
					label: t("schedule.v2.waitRescheduleSave"),
					variant: "primary",
					type: "submit",
					disabled: !valid || busy,
					onClick: submit,
				},
			]}
		>
			<div className="v2-cap-form" data-testid="v2-wait-reschedule-modal">
				<p className="v2-sch-task">{title}</p>
				<label className="v2-cap-label">
					{t("schedule.v2.waitRescheduleLabel")}
					<input
						className="v2-cap-field"
						type="datetime-local"
						value={value}
						onChange={(e) => setValue(e.target.value)}
					/>
				</label>
			</div>
		</EditorialModal>
	);
}
