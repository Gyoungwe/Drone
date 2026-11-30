import type { AppView } from "../../stores/ui";
import { MemoryView } from "../memory/MemoryView";
import { ScheduleView } from "../schedule/ScheduleView";
import { BotsView } from "./BotsView";

type BotModeAppView = "bots" | "memory" | "schedule";

export function isBotModeView(view: AppView): view is BotModeAppView {
	return view === "bots" || view === "memory" || view === "schedule";
}

/** 主区的 Bot 页、日程页与记忆页（左侧导航的三个入口）。 */
export function BotModeView({ view }: { view: BotModeAppView }) {
	return view === "memory" ? <MemoryView /> : view === "schedule" ? <ScheduleView /> : <BotsView />;
}
