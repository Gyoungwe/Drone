import { DESKTOP_COMMANDS, type DesktopCommand } from "@drone/shared";
import { getPi } from "../../api";
import { type MessageKey, useI18nStore, useT } from "../../i18n";
import { GroupLabel, Keycap, PanelHeader, Rows, SettingRow } from "./parts";

const MAC_KEYS: Record<string, string> = { CmdOrCtrl: "⌘", Shift: "⇧", Alt: "⌥", Ctrl: "⌃", Enter: "↩" };
const PC_KEYS: Record<string, string> = {
	CmdOrCtrl: "Ctrl",
	Shift: "Shift",
	Alt: "Alt",
	Ctrl: "Ctrl",
	Enter: "Enter",
};

/** Electron accelerator → 按键胶囊文字：mac「⌘ ⇧ [」，其他平台「Ctrl Shift [」 */
export function formatAccelerator(accelerator: string, isMac: boolean): string {
	const table = isMac ? MAC_KEYS : PC_KEYS;
	return accelerator
		.split("+")
		.map((part) => table[part] ?? part.toUpperCase())
		.join(" ");
}

const HINTS: Record<DesktopCommand, MessageKey> = {
	search: "settings.v2.shortcuts.search",
	"new-task": "settings.v2.shortcuts.newTask",
	"close-tab": "settings.v2.shortcuts.closeTab",
	settings: "settings.v2.shortcuts.settings",
	"prev-tab": "settings.v2.shortcuts.prevTab",
	"next-tab": "settings.v2.shortcuts.nextTab",
	send: "settings.v2.shortcuts.send",
	find: "settings.v2.shortcuts.find",
};

/** 快捷键：列出当前真实生效的组合键（与主进程菜单同一张表 DESKTOP_COMMANDS），只读 */
export function ShortcutsTab() {
	const t = useT();
	const language = useI18nStore((s) => s.language);
	const isMac = getPi().platform === "darwin";
	return (
		<section role="tabpanel" aria-label={t("settings.v2.tab.shortcuts")} data-testid="v2-settings-shortcuts">
			<PanelHeader
				title={t("settings.v2.tab.shortcuts")}
				description={t("settings.v2.shortcuts.description")}
			/>
			<GroupLabel>{t("settings.v2.shortcuts.group")}</GroupLabel>
			<Rows>
				{DESKTOP_COMMANDS.map((binding) => (
					<SettingRow
						key={binding.command}
						title={binding.label[language].replace(/…$/, "")}
						hint={t(HINTS[binding.command])}
						control={<Keycap>{formatAccelerator(binding.accelerator, isMac)}</Keycap>}
					/>
				))}
			</Rows>
		</section>
	);
}
