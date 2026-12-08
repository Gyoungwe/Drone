import { GearIcon } from "../../components/icons";
import { useT } from "../../i18n";
import { useSettingsStore } from "../../stores/settings";
import { useUpdateStore } from "../../stores/update";

/**
 * V2 侧栏底部的设置入口（负责人定：不要头像 / 称呼 / 版本，只留设置）：
 * 与上方导航项同一样式（展开时图标 + 「设置」，收起时只剩图标），点击直接打开系统设置大页面。
 * 仅在有已预置/已下载待重启更新时，叠加一个极克制的 6px 语义绿点（Zero-Box）。
 */
export function SettingsButton() {
	const t = useT();
	const open = useSettingsStore((s) => s.open);
	const hasReadyUpdate = useUpdateStore((s) => s.state?.phase === "downloaded");
	const label = t("workbench.nav.settings");
	const accessibleLabel = hasReadyUpdate ? `${label} · ${t("workbench.v2Account.updateReadyHint")}` : label;
	return (
		<div className="workbench-nav-account">
			<button
				type="button"
				className={`workbench-nav-item${open ? " is-active" : ""}`}
				aria-haspopup="dialog"
				aria-label={accessibleLabel}
				title={accessibleLabel}
				data-testid="v2-settings-button"
				onClick={() => useSettingsStore.getState().openWith("appearance")}
			>
				<GearIcon size={17} />
				<span>{label}</span>
				{hasReadyUpdate && (
					<i
						aria-hidden="true"
						data-testid="v2-settings-update-dot"
						style={{
							position: "absolute",
							insetBlockStart: 9,
							insetInlineEnd: 9,
							inlineSize: 6,
							blockSize: 6,
							borderRadius: "999px",
							background: "var(--color-ok)",
							pointerEvents: "none",
						}}
					/>
				)}
			</button>
		</div>
	);
}
