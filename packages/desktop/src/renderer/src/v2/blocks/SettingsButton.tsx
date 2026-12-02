import { GearIcon } from "../../components/icons";
import { useT } from "../../i18n";
import { useSettingsStore } from "../../stores/settings";

/**
 * V2 侧栏底部的设置入口（负责人定：不要头像 / 称呼 / 版本，只留设置）：
 * 与上方导航项同一样式（展开时图标 + 「设置」，收起时只剩图标），点击直接打开系统设置大页面。
 */
export function SettingsButton() {
	const t = useT();
	const open = useSettingsStore((s) => s.open);
	const label = t("workbench.nav.settings");
	return (
		<div className="workbench-nav-account">
			<button
				type="button"
				className={`workbench-nav-item${open ? " is-active" : ""}`}
				aria-haspopup="dialog"
				aria-label={label}
				title={label}
				data-testid="v2-settings-button"
				onClick={() => useSettingsStore.getState().openWith("appearance")}
			>
				<GearIcon size={17} />
				<span>{label}</span>
			</button>
		</div>
	);
}
