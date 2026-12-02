import type { ThemeMode } from "@drone/shared";
import { useState } from "react";
import { useT } from "../../i18n";
import { isSplashEnabled, setSplashEnabled } from "../../splash";
import { backgroundImageUrl, useThemeStore } from "../../stores/theme";
import { useUiPreferencesStore } from "../../stores/ui-preferences";
import { Switch } from "../ui/Switch";
import { SettingsRow } from "./SettingsRow";

const THEME_MODES: ThemeMode[] = ["light", "dark", "system"];
const THEME_LABEL_KEYS = {
	light: "settings.themeLight",
	dark: "settings.themeDark",
	system: "settings.themeSystem",
} as const;

/** 基础子页：主题模式 + 自定义背景图（选图/清除/遮罩浓度）+ 两个界面开关 */
function AppearanceBasics() {
	const t = useT();
	const mode = useThemeStore((s) => s.mode);
	const setMode = useThemeStore((s) => s.setMode);
	const background = useThemeStore((s) => s.background);
	const pickBackground = useThemeStore((s) => s.pickBackground);
	const clearBackground = useThemeStore((s) => s.clearBackground);
	const setBackgroundDim = useThemeStore((s) => s.setBackgroundDim);
	const centerOrbEnabled = useUiPreferencesStore((s) => s.centerOrbEnabled);
	const setCenterOrbEnabled = useUiPreferencesStore((s) => s.setCenterOrbEnabled);
	const [splashEnabled, setSplashState] = useState(() => isSplashEnabled());
	const toggleSplash = (enabled: boolean) => {
		setSplashEnabled(enabled);
		setSplashState(enabled);
	};

	return (
		<div className="settings-rows">
			<div className="settings-row">
				<div className="min-w-0">
					<h3 className="settings-row-title">{t("settings.theme")}</h3>
					<p className="settings-row-hint" title={t("settings.themeHint")}>
						{t("settings.themeHint")}
					</p>
				</div>
				<div className="flex shrink-0 gap-2">
					{THEME_MODES.map((m) => (
						<button
							key={m}
							type="button"
							className={`rounded-md border px-2 py-1 text-xs transition-colors ${
								mode === m
									? "border-ink bg-ink text-on-ink"
									: "border-border text-ink-2 hover:border-border-strong hover:bg-hover"
							}`}
							onClick={() => setMode(m)}
						>
							{t(THEME_LABEL_KEYS[m])}
						</button>
					))}
				</div>
			</div>
			<div className="settings-row settings-row-column">
				<div className="flex items-center justify-between gap-4">
					<div className="min-w-0">
						<h3 className="settings-row-title">{t("settings.background")}</h3>
						<p className="settings-row-hint" title={t("settings.backgroundHint")}>
							{t("settings.backgroundHint")}
						</p>
					</div>
					<div className="flex shrink-0 items-center gap-2">
						{background.image ? (
							<img
								src={backgroundImageUrl(background.image)}
								alt=""
								className="h-10 w-16 rounded-md border border-border object-cover"
							/>
						) : (
							<div className="flex h-10 w-16 items-center justify-center rounded-md border border-dashed border-border text-[11px] text-ink-faint">
								—
							</div>
						)}
						<div className="flex gap-2">
							<button
								type="button"
								className="rounded-md border border-border px-2 py-1 text-xs text-ink-2 transition-colors hover:border-border-strong hover:bg-hover"
								onClick={() => void pickBackground()}
							>
								{t(background.image ? "settings.backgroundChange" : "settings.backgroundPick")}
							</button>
							{background.image && (
								<button
									type="button"
									className="rounded-md px-2 py-1 text-xs text-err transition-colors hover:bg-err/10"
									onClick={clearBackground}
								>
									{t("settings.backgroundClear")}
								</button>
							)}
						</div>
					</div>
				</div>
				{background.image && (
					<div className="settings-row-sub mt-2 flex items-center gap-2">
						<span className="w-16 shrink-0 text-xs text-ink-dim">{t("settings.backgroundDim")}</span>
						<input
							type="range"
							min={20}
							max={100}
							value={Math.round(background.dim * 100)}
							onChange={(e) => setBackgroundDim(Number(e.target.value) / 100)}
							className="h-1 flex-1 accent-[var(--color-ink)]"
							aria-label={t("settings.backgroundDim")}
						/>
						<span className="w-8 shrink-0 text-right text-xs tabular-nums text-ink-dim">
							{Math.round(background.dim * 100)}%
						</span>
					</div>
				)}
			</div>
			<SettingsRow title={t("settings.centerOrb")} hint={t("settings.centerOrbHint")}>
				<Switch checked={centerOrbEnabled} onCheckedChange={setCenterOrbEnabled} />
			</SettingsRow>
			<SettingsRow title={t("settings.splashAnimation")} hint={t("settings.splashAnimationHint")}>
				<Switch checked={splashEnabled} onCheckedChange={toggleSplash} />
			</SettingsRow>
		</div>
	);
}

/** 外观面板：主题、背景与界面开关（UI 插件管理在 设置 › 高级 › UI 插件） */
export function AppearancePanel() {
	return <AppearanceBasics />;
}
