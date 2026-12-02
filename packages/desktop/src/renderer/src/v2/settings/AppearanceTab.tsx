import type { ThemeMode } from "@drone/shared";
import { useState } from "react";
import { Switch } from "../../components/ui/Switch";
import { type Language, useI18nStore, useT } from "../../i18n";
import { getSplashPreference, type SplashPreference, setSplashPreference } from "../../splash";
import { useThemeStore } from "../../stores/theme";
import { pushToast } from "../../stores/toasts";
import { useSidebarPrefs } from "../sidebar-prefs";
import { GroupLabel, PanelHeader, Rows, Segmented, Select, SettingRow } from "./parts";
import { READER_FONT_SIZES, type ReaderFontSize, useV2Prefs } from "./v2-prefs";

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

/** 称呼（侧栏底部账户区显示，只存本机）：回车或移开焦点即保存 */
function NicknameRow({ t }: { t: T }) {
	const nickname = useSidebarPrefs((s) => s.nickname);
	const setNickname = useSidebarPrefs((s) => s.setNickname);
	const [draft, setDraft] = useState(nickname);
	const commit = () => {
		if (draft.trim() === nickname) return;
		setNickname(draft);
		saved(`${t("settings.v2.appearance.nickname")} · ${draft.trim() || t("workbench.v2Account.unnamed")}`);
	};
	return (
		<SettingRow
			title={t("settings.v2.appearance.nickname")}
			hint={t("settings.v2.appearance.nicknameHint")}
			control={
				<input
					className="v2-set-field-text v2-set-nickname"
					value={draft}
					maxLength={40}
					placeholder={t("workbench.v2Account.unnamed")}
					aria-label={t("settings.v2.appearance.nickname")}
					onChange={(e) => setDraft(e.target.value)}
					onBlur={commit}
					onKeyDown={(e) => {
						if (e.key === "Enter") e.currentTarget.blur();
					}}
				/>
			}
		/>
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
			<NicknameRow t={t} />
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
			role="tabpanel"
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
