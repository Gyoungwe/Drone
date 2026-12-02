import { getPi } from "../api";
import { translate, useI18nStore } from "../i18n";
import { useTranscriptStore } from "../stores/transcript";
import { type InstallUpdateDeps, restartGuarded } from "./install-update";

/** confirm 缺省用系统框（旧界面）；V2 传 askRestartConfirm（产品弹窗）。 */
export function restartForResearchSkillsWithGuard(
	confirm: InstallUpdateDeps["confirm"] = (running) =>
		window.confirm(translate(useI18nStore.getState().language, "update.confirmRunning", { count: running })),
): Promise<boolean> {
	return restartGuarded({
		sessions: () => Object.values(useTranscriptStore.getState().bySession),
		confirm,
		install: () => getPi().restartForResearchSkills(),
	});
}
