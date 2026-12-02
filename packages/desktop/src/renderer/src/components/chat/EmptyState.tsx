import { useEffect, useState } from "react";
import { useI18nStore, useT } from "../../i18n";
import { PluginEntryHost, usePluginEntries } from "../../plugins/PluginRegions";
import { UI_REGIONS } from "../../plugins/slots";
import { useUiStore } from "../../stores/ui";
import { Composer } from "../composer/Composer";
import { ProjectBranchPicker } from "../projects/ProjectBranchPicker";
import { DailyDiscoveryCard } from "./DailyDiscoveryCard";
import { HomeCards } from "./HomeCards";

type GreetingSlot = "dawn" | "morning" | "noon" | "afternoon" | "evening" | "lateNight";

function greetingSlot(hour: number): GreetingSlot {
	if (hour >= 5 && hour < 8) return "dawn";
	if (hour >= 8 && hour < 12) return "morning";
	if (hour >= 12 && hour < 14) return "noon";
	if (hour >= 14 && hour < 18) return "afternoon";
	if (hour >= 18 && hour < 22) return "evening";
	return "lateNight";
}

function formatClock(now: Date): string {
	const hh = String(now.getHours()).padStart(2, "0");
	const mm = String(now.getMinutes()).padStart(2, "0");
	return `${hh}:${mm}`;
}

function formatDateLine(now: Date, lang: "zh" | "en"): string {
	return new Intl.DateTimeFormat(lang === "zh" ? "zh-CN" : "en-US", {
		month: lang === "zh" ? "long" : "short",
		day: "numeric",
		weekday: "short",
	}).format(now);
}

/**
 * 空态（U8 + #5）：实时更新时钟 + 6 时段问候语 + 居中输入框 + 仅项目选择（无 Git 分支）。
 * 各部分默认开（旧界面）；V2 主页按负责人要求关掉每日发现、主页卡片与插件主页区（如「研究工作台」）。
 */
export function EmptyState({
	discovery = true,
	cards = true,
	pluginSections = true,
}: {
	discovery?: boolean;
	cards?: boolean;
	pluginSections?: boolean;
}) {
	const t = useT();
	const language = useI18nStore((s) => s.language);
	const homeSections = usePluginEntries(UI_REGIONS.HomeSection);
	const [now, setNow] = useState(() => new Date());

	useEffect(() => {
		useUiStore.getState().setPanelOpen(false);
	}, []);

	useEffect(() => {
		const timer = setInterval(() => setNow(new Date()), 1000);
		return () => clearInterval(timer);
	}, []);

	const slot = greetingSlot(now.getHours());

	return (
		<div className="flex h-full min-h-0 flex-col items-center overflow-y-auto px-8 py-10">
			<div className="my-auto flex w-full flex-col items-center gap-8 pb-[4vh]">
				{discovery && <DailyDiscoveryCard language={language} />}
				<div className="flex flex-col items-center text-center" data-testid="home-greeting">
					<time
						dateTime={now.toISOString()}
						className="font-serif-sc text-[44px] leading-none font-light tracking-tight tabular-nums text-ink"
						data-testid="home-live-clock"
					>
						{formatClock(now)}
					</time>
					<span className="mt-2 text-[12px] font-medium tracking-wide text-ink-dim">
						{formatDateLine(now, language)}
					</span>
					<h1 className="font-serif-sc mt-3 text-[24px] leading-8 text-ink">{t(`home.greeting.${slot}`)}</h1>
					<p className="mt-2 text-[13px] text-ink-faint">{t("home.intro")}</p>
				</div>
				<div className="flex w-full flex-col items-center gap-2">
					<Composer centered />
					<ProjectBranchPicker />
				</div>
				{cards && <HomeCards />}
				{pluginSections &&
					homeSections.map((entry) => (
						<div key={entry.id} className="w-full" data-plugin={entry.pluginName}>
							<PluginEntryHost entry={entry} />
						</div>
					))}
			</div>
		</div>
	);
}
