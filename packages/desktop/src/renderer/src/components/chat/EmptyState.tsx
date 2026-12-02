import { useI18nStore, useT } from "../../i18n";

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

/** 首页时钟 + 日期 + 6 时段问候 + 介绍（新旧首页共用同一模板） */
export function HomeGreeting({ now }: { now: Date }) {
	const t = useT();
	const language = useI18nStore((s) => s.language);
	return (
		<div className="flex flex-col items-center text-center" data-testid="home-greeting">
			<time
				dateTime={now.toISOString()}
				className="font-serif-sc text-[44px] leading-none font-light tracking-tight tabular-nums text-ink"
				data-testid="home-live-clock"
			>
				{formatClock(now)}
			</time>
			<span className="mt-2 text-[12px] font-medium tracking-wide tabular-nums text-ink-dim">
				{formatDateLine(now, language)}
			</span>
			<h1 className="font-serif-sc mt-3 text-[24px] leading-8 text-ink">
				{t(`home.greeting.${greetingSlot(now.getHours())}`)}
			</h1>
			<p className="mt-2 text-[13px] text-ink-faint">{t("home.intro")}</p>
		</div>
	);
}
