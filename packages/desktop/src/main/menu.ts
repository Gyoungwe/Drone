import type { MenuItemConstructorOptions } from "electron";

/**
 * 原生菜单模板。只在 macOS 安装（系统菜单栏，承担关于、复制粘贴、窗口和退出）；
 * Windows/Linux 保持无菜单。应用内快捷键由渲染层 `commandForKey` 处理，不经菜单转发。
 */
export function buildMenuTemplate(appName = "Drone"): MenuItemConstructorOptions[] {
	return [
		{
			label: appName,
			submenu: [
				{ role: "about" },
				{ type: "separator" },
				{ role: "hide" },
				{ role: "hideOthers" },
				{ role: "unhide" },
				{ type: "separator" },
				{ role: "quit" },
			],
		},
		{ role: "editMenu" },
		{
			label: "View",
			submenu: [
				{ role: "reload" },
				{ role: "forceReload" },
				{ role: "toggleDevTools" },
				{ type: "separator" },
				{ role: "togglefullscreen" },
			],
		},
		{ role: "windowMenu" },
	];
}
