import type { ThemeMode } from "@drone/shared";
import { useState } from "react";
import { type Language, useI18nStore, useT } from "../../i18n";
import { getSplashPreference, type SplashPreference, setSplashPreference } from "../../splash";
import { useThemeStore } from "../../stores/theme";
import { pushToast } from "../../stores/toasts";
import { Segmented, Select, Switch } from "../primitives";
import { GroupLabel, PanelHeader, Rows, SettingRow } from "./parts";
import { FONT_SCALES, type FontScale, READER_FONT_SIZES, type ReaderFontSize, useV2Prefs } from "./v2-prefs";

type T = ReturnType<typeof useT>;

const saved = (detail: string) => pushToast("info", "settings.v2.saved", detail);

const THEMES: readonly ThemeMode[] = ["light", "dark", "system"];

/** 三张主题卡：缩略色块 + 名称 + 一句说明；选中墨色描边 */
function ThemeCards({ t }: { t: T }) {
	const mode = useThemeStore((s) => s.mode);
	const setMode = useThemeStore((s) => s.setMode);
	return (
		<fieldset className="v2-set-themes">
			<legend className="sr-only">{t("settings.v2.appearance.themeGroup")}</legend>
			{THEMES.map((m) => (
				<button
					key={m}
					type="button"
					aria-pressed={mode === m}
					className={`v2-set-theme${mode === m ? " is-on" : ""}`}
					onClick={() => {
						setMode(m);
						saved(t(`settings.v2.appearance.${m}`));
					}}
				>
					<span className={`v2-set-swatch is-${m}`} aria-hidden="true">
						<span />
						<span />
					</span>
					<span className="v2-set-theme-name">{t(`settings.v2.appearance.${m}`)}</span>
					<span className="v2-set-theme-sub">{t(`settings.v2.appearance.${m}Sub`)}</span>
				</button>
			))}
		</fieldset>
	);
}

const SPLASH: readonly SplashPreference[] = ["auto", "full", "fast", "off"];
const SPLASH_LABEL = {
	auto: "settings.v2.appearance.splashAuto",
	full: "settings.v2.appearance.splashFull",
	fast: "settings.v2.appearance.splashFast",
	off: "settings.v2.appearance.splashOff",
} as const;

const FONT_SCALE_LABEL = {
	sm: "settings.v2.appearance.scaleSm",
	md: "settings.v2.appearance.scaleMd",
	lg: "settings.v2.appearance.scaleLg",
	xl: "settings.v2.appearance.scaleXl",
} as const;

function FontScaleRows({ t }: { t: T }) {
	const uiFontScale = useV2Prefs((s) => s.uiFontScale);
	const setUiFontScale = useV2Prefs((s) => s.setUiFontScale);
	const codeFontScale = useV2Prefs((s) => s.codeFontScale);
	const setCodeFontScale = useV2Prefs((s) => s.setCodeFontScale);
	const scaleOptions = FONT_SCALES.map((value) => ({ value, label: t(FONT_SCALE_LABEL[value]) }));
	return (
		<>
			<SettingRow
				title={t("settings.v2.appearance.uiFontScale")}
				hint={t("settings.v2.appearance.uiFontScaleHint")}
				control={
					<Segmented<FontScale>
						label={t("settings.v2.appearance.uiFontScale")}
						value={uiFontScale}
						options={scaleOptions}
						onChange={(value) => {
							setUiFontScale(value);
							saved(`${t("settings.v2.appearance.uiFontScale")} · ${t(FONT_SCALE_LABEL[value])}`);
						}}
					/>
				}
			/>
			<SettingRow
				title={t("settings.v2.appearance.codeFontScale")}
				hint={t("settings.v2.appearance.codeFontScaleHint")}
				control={
					<Segmented<FontScale>
						label={t("settings.v2.appearance.codeFontScale")}
						value={codeFontScale}
						options={scaleOptions}
						onChange={(value) => {
							setCodeFontScale(value);
							saved(`${t("settings.v2.appearance.codeFontScale")} · ${t(FONT_SCALE_LABEL[value])}`);
						}}
					/>
				}
			/>
		</>
	);
}

function DetailRows({ t }: { t: T }) {
	const language = useI18nStore((s) => s.language);
	const setLanguage = useI18nStore((s) => s.setLanguage);
	const [splash, setSplash] = useState(() => getSplashPreference());
	const homeHorizon = useV2Prefs((s) => s.homeHorizon);
	const setHomeHorizon = useV2Prefs((s) => s.setHomeHorizon);
	const fontSize = useV2Prefs((s) => s.readerFontSize);
	const setFontSize = useV2Prefs((s) => s.setReaderFontSize);
	return (
		<Rows>
			<SettingRow
				title={t("settings.v2.appearance.language")}
				hint={t("settings.languageHint")}
				control={
					<Segmented<Language>
						label={t("settings.v2.appearance.language")}
						value={language}
						options={[
							{ value: "zh", label: "中文" },
							{ value: "en", label: "English" },
						]}
						onChange={setLanguage}
					/>
				}
			/>
			<SettingRow
				title={t("settings.v2.appearance.splash")}
				hint={t("settings.v2.appearance.splashHint")}
				control={
					<Segmented<SplashPreference>
						label={t("settings.v2.appearance.splash")}
						value={splash}
						options={SPLASH.map((value) => ({ value, label: t(SPLASH_LABEL[value]) }))}
						onChange={(value) => {
							setSplashPreference(value);
							setSplash(value);
							saved(`${t("settings.v2.appearance.splash")} · ${t(SPLASH_LABEL[value])}`);
						}}
					/>
				}
			/>
			<SettingRow
				title={t("settings.v2.appearance.horizon")}
				hint={t("settings.v2.appearance.horizonHint")}
				control={
					<Switch
						checked={homeHorizon}
						aria-label={t("settings.v2.appearance.horizon")}
						onCheckedChange={setHomeHorizon}
					/>
				}
			/>
			<FontScaleRows t={t} />
			<SettingRow
				title={t("settings.v2.appearance.fontSize")}
				hint={t("settings.v2.appearance.fontSizeHint")}
				control={
					<Select
						label={t("settings.v2.appearance.fontSize")}
						value={String(fontSize)}
						options={READER_FONT_SIZES.map((size) => ({
							value: String(size),
							label: t(`settings.v2.appearance.font${size}`),
						}))}
						onChange={(value) => {
							const size = Number(value) as ReaderFontSize;
							setFontSize(size);
							saved(t(`settings.v2.appearance.font${size}`));
						}}
					/>
				}
			/>
		</Rows>
	);
}

/** 外观：主题色调 + 语言 / 启动动画节奏 / 首页草坡线 / 正文字号（旧「通用」里的语言并入这里） */
export function AppearanceTab() {
	const t = useT();
	return (
		<section
			id="v2-settings-panel-appearance"
			role="tabpanel"
			aria-labelledby="v2-settings-tab-appearance"
			aria-label={t("settings.v2.tab.appearance")}
			data-testid="v2-settings-appearance"
		>
			<PanelHeader
				title={t("settings.v2.tab.appearance")}
				description={t("settings.v2.appearance.description")}
			/>
			<GroupLabel>{t("settings.v2.appearance.themeGroup")}</GroupLabel>
			<ThemeCards t={t} />
			<GroupLabel>{t("settings.v2.appearance.detailGroup")}</GroupLabel>
			<DetailRows t={t} />
		</section>
	);
}
