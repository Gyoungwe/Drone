import { translate, useI18nStore } from "../i18n";
import { askConfirm } from "./confirm-store";

/** 有回合在跑时重启（安装更新 / 启用研究技能）前的确认：取代 window.confirm。 */
export function askRestartConfirm(running: number): Promise<boolean> {
	const language = useI18nStore.getState().language;
	return askConfirm({
		title: translate(language, "update.confirmRunning", { count: running }),
		confirmLabel: translate(language, "update.restart"),
		danger: true,
	});
}

/** 把文件移到回收站前的确认（文件右键菜单「删除」）：取代 window.confirm。 */
export function askTrashConfirm(name: string): Promise<boolean> {
	const language = useI18nStore.getState().language;
	return askConfirm({
		title: translate(language, "contextMenu.file.confirmDelete", { name }),
		confirmLabel: translate(language, "contextMenu.file.delete"),
		danger: true,
	});
}
