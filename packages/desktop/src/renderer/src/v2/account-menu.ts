import type { AppInfo, UpdateState } from "@drone/shared";
import { getPi } from "../api";
import type { ContextMenuGroups, ContextMenuItem } from "../components/ui/ContextMenu";
import { useContextMenuStore } from "../components/ui/ContextMenu";
import type { useT } from "../i18n";
import { installUpdateWithGuard } from "../lib/install-update-app";
import { type SettingsCategory, useSettingsStore } from "../stores/settings";
import { pushToast } from "../stores/toasts";
import { useSidebarPrefs } from "./sidebar-prefs";

type T = ReturnType<typeof useT>;

const fail = (error: unknown) =>
	pushToast("error", "contextMenu.failed", String((error as Error)?.message ?? error));

/** 设置直达：V2 设置严格四类里能从菜单进的两类（关于在下面单列；快捷键在设置窗内切换） */
const SETTINGS: readonly {
	category: SettingsCategory;
	label: "settings.v2.tab.appearance" | "settings.v2.tab.providers";
}[] = [
	{ category: "appearance", label: "settings.v2.tab.appearance" },
	{ category: "models", label: "settings.v2.tab.providers" },
];

/** 更新项随更新状态变化：检查 → 检查中 → 下载 vX（或去发布页手动下载）→ 下载中 → 重启以安装 */
export function updateMenuItem(state: UpdateState | null, appInfo: AppInfo | null, t: T): ContextMenuItem {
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
			label: t("workbench.v2Account.install", { version: state.version }),
			onSelect: () => void installUpdateWithGuard().catch(fail),
		};
	if (state?.phase === "available" && state.manual)
		return {
			...base,
			label: t("workbench.v2Account.openRelease", { version: state.version }),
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

function askNickname(t: T): void {
	useContextMenuStore.getState().askText({
		title: t("workbench.v2Account.nicknameTitle"),
		initial: useSidebarPrefs.getState().nickname,
		confirmLabel: t("common.save"),
		onSubmit: (name) => useSidebarPrefs.getState().setNickname(name),
	});
}

/**
 * V2 账户菜单（复用右键菜单模板）：设置称呼… / 设置分类直达 / 更新 / 关于 Drone。
 * 「帮助」与「关于」在旧菜单里打开同一页，这里合并为「关于 Drone」。
 */
export function buildAccountMenu(
	state: UpdateState | null,
	appInfo: AppInfo | null,
	t: T,
): ContextMenuGroups {
	const settings = useSettingsStore.getState();
	return [
		[{ id: "nickname", label: t("workbench.v2Account.nickname"), onSelect: () => askNickname(t) }],
		SETTINGS.map(({ category, label }) => ({
			id: `settings:${category}`,
			label: t(label),
			onSelect: () => settings.openWith(category),
		})),
		[
			updateMenuItem(state, appInfo, t),
			{ id: "about", label: t("workbench.v2Account.about"), onSelect: () => settings.openWith("about") },
		],
	];
}

/** 菜单估算高度：在按钮上方展开（右键菜单模板只认左上角坐标） */
export function accountMenuHeight(groups: ContextMenuGroups): number {
	const items = groups.reduce((n, g) => n + g.length, 0);
	return items * 32 + (groups.length - 1) * 9 + 8;
}
