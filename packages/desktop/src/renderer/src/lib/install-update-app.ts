import { getPi } from "../api";
import { translate, useI18nStore } from "../i18n";
import { useTranscriptStore } from "../stores/transcript";
import { type InstallUpdateDeps, installUpdateGuarded, restartGuarded } from "./install-update";

const defaultConfirm: InstallUpdateDeps["confirm"] = (running) =>
	window.confirm(translate(useI18nStore.getState().language, "update.confirmRunning", { count: running }));

/** confirm 缺省用系统框（旧界面）；V2 传 askRestartConfirm（产品弹窗）。 */
export function installUpdateWithGuard(
	confirm: InstallUpdateDeps["confirm"] = defaultConfirm,
): Promise<boolean> {
	return installUpdateGuarded({
		sessions: () => Object.values(useTranscriptStore.getState().bySession),
		confirm,
		install: () => getPi().installUpdate(),
	});
}

/** 启用/更新研究技能后按相同运行中守卫触发重启。 */
export function restartForResearchSkillsWithGuard(
	confirm: InstallUpdateDeps["confirm"] = defaultConfirm,
): Promise<boolean> {
	return restartGuarded({
		sessions: () => Object.values(useTranscriptStore.getState().bySession),
		confirm,
		install: () => getPi().restartForResearchSkills(),
	});
}
