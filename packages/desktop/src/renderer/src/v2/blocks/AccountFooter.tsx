import type { AppInfo } from "@drone/shared";
import { type MouseEvent, useEffect, useState } from "react";
import { getPi } from "../../api";
import { useContextMenuStore } from "../../components/ui/ContextMenu";
import { useT } from "../../i18n";
import { useUpdateStore } from "../../stores/update";
import { accountMenuHeight, buildAccountMenu } from "../account-menu";
import { useSidebarPrefs } from "../sidebar-prefs";

/**
 * V2 侧栏底部账户区：头像（称呼首字）+ 称呼 + 「Drone 版本 · 有新版本」+ ···；点击在上方展开账户菜单
 * （右键菜单模板）。沿用旧账户按钮的类名，收起侧栏时只剩头像。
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
	const openMenu = (e: MouseEvent<HTMLButtonElement>) => {
		const groups = buildAccountMenu(update, appInfo, t);
		const r = e.currentTarget.getBoundingClientRect();
		useContextMenuStore.getState().open(r.left, r.top - accountMenuHeight(groups) - 4, groups);
	};
	const name = nickname || t("workbench.v2Account.unnamed");
	return (
		<div className="workbench-nav-account v2-account" data-testid="v2-account">
			<button
				type="button"
				className="workbench-nav-account-button v2-account-button"
				onClick={openMenu}
				aria-haspopup="menu"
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
					<span className="v2-account-more" aria-hidden="true">
						···
					</span>
				</span>
			</button>
		</div>
	);
}
