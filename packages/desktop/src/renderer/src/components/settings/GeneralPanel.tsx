import type { ContextManagerMode } from "@drone/shared";
import type { Language } from "../../i18n";
import { useI18nStore, useT } from "../../i18n";
import { useSettingsStore } from "../../stores/settings";
import { SigningNotice } from "../bots/SigningNotice";
import { BackgroundJobsSettingsRow } from "./BackgroundJobsSettingsRow";
import { DesktopSettings } from "./DesktopSettings";
import { MemorySettingsRow } from "./MemorySettingsRow";
import { SettingsRow } from "./SettingsRow";

const CONTEXT_MANAGER_MODES: ContextManagerMode[] = ["evaporation", "off"];

/**
 * 通用设置首页（#20 #21 #22 #23 重写）：
 * - 分组黑白灰卡片布局，移除冗余的跨会话频道协作（#21，已由 Bot 模式接管）与 SSH 守卫卡片（#23，已由统一权限拦截接管）。
 */
export function GeneralPanel() {
	const t = useT();
	const language = useI18nStore((s) => s.language);
	const setLanguage = useI18nStore((s) => s.setLanguage);
	const contextManagerMode = useSettingsStore((s) => s.contextManagerMode);
	const setContextManagerMode = useSettingsStore((s) => s.setContextManagerMode);

	return (
		<div className="space-y-4">
			<section className="rounded-xl border border-border bg-canvas/50 px-4 py-1">
				<div className="settings-rows">
					<SettingsRow title={t("settings.language")} hint={t("settings.languageHint")}>
						<div className="inline-flex rounded-lg border border-border bg-surface p-0.5">
							{(["zh", "en"] as Language[]).map((lang) => (
								<button
									key={lang}
									type="button"
									className={`rounded-md px-3 py-1 text-xs font-medium transition-colors ${
										language === lang ? "bg-ink text-on-ink" : "text-ink-dim hover:text-ink"
									}`}
									onClick={() => setLanguage(lang)}
								>
									{t(`lang.${lang}`)}
								</button>
							))}
						</div>
					</SettingsRow>
					<SettingsRow
						title={t("settings.contextManager")}
						hint={contextManagerMode ? t(`settings.contextManagerHint.${contextManagerMode}`) : undefined}
					>
						<div className="inline-flex rounded-lg border border-border bg-surface p-0.5">
							{CONTEXT_MANAGER_MODES.map((mode) => (
								<button
									key={mode}
									type="button"
									disabled={contextManagerMode === null}
									className={`rounded-md px-3 py-1 text-xs font-medium transition-colors disabled:opacity-50 ${
										contextManagerMode === mode ? "bg-ink text-on-ink" : "text-ink-dim hover:text-ink"
									}`}
									onClick={() => void setContextManagerMode(mode)}
								>
									{t(`settings.contextManagerMode.${mode}`)}
								</button>
							))}
						</div>
					</SettingsRow>
				</div>
			</section>

			<section className="rounded-xl border border-border bg-canvas/50 px-4 py-1">
				<div className="settings-rows">
					<MemorySettingsRow />
				</div>
			</section>

			<BackgroundJobsSettingsRow />

			<SigningNotice />

			<section className="rounded-xl border border-border bg-canvas/50 px-4 py-1">
				<div className="settings-rows">
					<DesktopSettings />
				</div>
			</section>
		</div>
	);
}
