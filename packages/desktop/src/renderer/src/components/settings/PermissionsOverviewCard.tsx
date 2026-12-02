import { useState } from "react";
import { useT } from "../../i18n";
import { Button } from "../ui/Button";

export function PermissionsResetButton({ onReset, disabled }: { onReset: () => void; disabled: boolean }) {
	const t = useT();
	const [confirming, setConfirming] = useState(false);
	if (!confirming) {
		return (
			<Button
				size="sm"
				disabled={disabled}
				onClick={() => setConfirming(true)}
				data-testid="permissions-reset"
			>
				{t("settings.permissions.restoreDefaults")}
			</Button>
		);
	}
	return (
		<span className="flex items-center gap-2 text-xs text-ink-dim" data-testid="permissions-reset-confirm">
			{t("settings.permissions.restoreConfirm")}
			<Button
				size="sm"
				tone="danger"
				variant="primary"
				onClick={() => {
					setConfirming(false);
					onReset();
				}}
			>
				{t("settings.permissions.restoreDefaults")}
			</Button>
			<Button size="sm" onClick={() => setConfirming(false)}>
				{t("common.cancel")}
			</Button>
		</span>
	);
}

/** 收拢后的权限模型总览卡（#29）：一眼讲清「默认 / 完全放行」双模式与审批栏四键记忆，不再让用户迷失在底层 JSON 规则表里。 */
export function PermissionsOverviewCard() {
	const t = useT();
	return (
		<section className="rounded-xl border border-border bg-canvas/50 p-4" data-testid="permissions-overview">
			<h4 className="text-[12px] font-semibold text-ink">{t("settings.permissions.overviewTitle")}</h4>
			<div className="mt-3 grid gap-3 sm:grid-cols-2">
				<div className="rounded-lg border border-border bg-surface p-3">
					<div className="flex items-center gap-2">
						<span className="h-2 w-2 rounded-full bg-ok" aria-hidden="true" />
						<strong className="text-[12px] font-medium text-ink">
							{t("settings.permissions.modeDefaultTitle")}
						</strong>
					</div>
					<p className="mt-1 text-[11px] leading-relaxed text-ink-dim">
						{t("settings.permissions.modeDefaultDesc")}
					</p>
				</div>
				<div className="rounded-lg border border-border bg-surface p-3">
					<div className="flex items-center gap-2">
						<span className="h-2 w-2 rounded-full bg-warn" aria-hidden="true" />
						<strong className="text-[12px] font-medium text-ink">
							{t("settings.permissions.modeFullTitle")}
						</strong>
					</div>
					<p className="mt-1 text-[11px] leading-relaxed text-ink-dim">
						{t("settings.permissions.modeFullDesc")}
					</p>
				</div>
			</div>
			<div className="mt-3 rounded-lg border border-border bg-surface px-3 py-2 text-[11px] text-ink-dim">
				<strong className="mr-2 font-medium text-ink">{t("settings.permissions.dockTitle")}:</strong>
				<span>{t("settings.permissions.dockDesc")}</span>
			</div>
		</section>
	);
}
