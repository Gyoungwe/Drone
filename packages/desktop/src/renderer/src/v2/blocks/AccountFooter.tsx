import type { AppInfo } from "@drone/shared";
import { useEffect, useState } from "react";
import { getPi } from "../../api";
import { useT } from "../../i18n";
import { useSettingsStore } from "../../stores/settings";
import { useUpdateStore } from "../../stores/update";
import { useSidebarPrefs } from "../sidebar-prefs";

/**
 * V2 侧栏底部账户区：头像（称呼首字）+ 称呼 + 「Drone 版本 · 有新版本」；点击直接打开系统设置大页面
 * （负责人定：不再弹小菜单；有新版本时落在「关于」，否则「外观」；称呼在设置 › 外观里改）。
 * 沿用旧账户按钮的类名，收起侧栏时只剩头像。
 */
export function AccountFooter() {
	const t = useT();
	const nickname = useSidebarPrefs((s) => s.nickname);
	const update = useUpdateStore((s) => s.state);
	const [appInfo, setAppInfo] = useState<AppInfo | null>(null);
	useEffect(() => {
		void getPi()
			.getAppInfo()
			.then(setAppInfo)
			.catch((error: unknown) => console.error("getAppInfo failed", error));
	}, []);
	const hasUpdate = update?.phase === "available" || update?.phase === "downloaded";
	const openSettings = () => useSettingsStore.getState().openWith(hasUpdate ? "about" : "appearance");
	const name = nickname || t("workbench.v2Account.unnamed");
	return (
		<div className="workbench-nav-account v2-account" data-testid="v2-account">
			<button
				type="button"
				className="workbench-nav-account-button v2-account-button"
				onClick={openSettings}
				aria-haspopup="dialog"
				aria-label={t("workbench.v2Account.label")}
				title={t("workbench.v2Account.label")}
			>
				<span className="workbench-nav-avatar" aria-hidden="true">
					{(nickname || "D").slice(0, 1).toUpperCase()}
					{hasUpdate && <span className="v2-account-dot" />}
				</span>
				<span className="v2-account-text">
					<span className={`v2-account-name${nickname ? "" : " is-unset"}`}>{name}</span>
					<span className="v2-account-meta">
						{appInfo ? `Drone ${appInfo.version}` : "Drone"}
						{hasUpdate && (
							<span className="v2-account-update"> · {t("workbench.v2Account.updateBadge")}</span>
						)}
					</span>
				</span>
			</button>
		</div>
	);
}
