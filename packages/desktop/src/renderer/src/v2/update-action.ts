import type { AppInfo, UpdateState } from "@drone/shared";
import { getPi } from "../api";
import type { ContextMenuItem } from "../components/ui/ContextMenu";
import type { useT } from "../i18n";
import { installUpdateWithGuard } from "../lib/install-update-app";
import { pushToast } from "../stores/toasts";
import { askRestartConfirm } from "./product-confirms";

type T = ReturnType<typeof useT>;

const fail = (error: unknown) =>
	pushToast("error", "contextMenu.failed", String((error as Error)?.message ?? error));

/**
 * 更新按钮的状态机（检查 → 检查中 → 下载 vX（或去发布页手动下载）→ 下载中 → 重启以安装）：
 * 返回 { label, disabled, onSelect }，设置 › 关于的按钮直接用它。
 */
export function updateAction(state: UpdateState | null, appInfo: AppInfo | null, t: T): ContextMenuItem {
	const base = { id: "update" };
	if (state?.phase === "checking")
		return { ...base, label: t("workbench.v2Account.checking"), disabled: true, onSelect: () => undefined };
	if (state?.phase === "downloading")
		return {
			...base,
			label: t("workbench.v2Account.downloading", { percent: Math.round(state.percent) }),
			disabled: true,
			onSelect: () => undefined,
		};
	if (state?.phase === "downloaded")
		return {
			...base,
			label:
				state.kind === "core"
					? t("workbench.v2Account.applyCore", { version: state.version })
					: t("workbench.v2Account.install", { version: state.version }),
			onSelect: () => void installUpdateWithGuard(askRestartConfirm).catch(fail),
		};
	if (state?.phase === "available" && state.manual)
		return {
			...base,
			label:
				state.kind === "shell"
					? t("workbench.v2Account.downloadInstaller", { version: state.version })
					: t("workbench.v2Account.openRelease", { version: state.version }),
			disabled: !appInfo,
			onSelect: () =>
				void getPi().openExternal(`${appInfo?.repoUrl}/releases/tag/v${state.version}`).catch(fail),
		};
	if (state?.phase === "available")
		return {
			...base,
			label: t("workbench.v2Account.download", { version: state.version }),
			onSelect: () => void getPi().downloadUpdate().catch(fail),
		};
	return {
		...base,
		label: t("workbench.v2Account.checkUpdate"),
		onSelect: () => void getPi().checkForUpdates().catch(fail),
	};
}
