import { MemoryView } from "../memory/MemoryView";
import { BotsView } from "./BotsView";

/** 主区的 Bot 页与记忆页（左侧导航的两个入口）。 */
export function BotModeView({ view }: { view: "bots" | "memory" }) {
	return view === "memory" ? <MemoryView /> : <BotsView />;
}
