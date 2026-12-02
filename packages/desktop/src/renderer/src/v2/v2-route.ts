import type { MessageKey } from "../i18n";
import type { AppView } from "../stores/ui";

/** V2 主区要显示什么：已搭好的积木，或「还没搭」页（带目的地名称的文案键 / 插件标题）。 */
export type V2Route =
	| { kind: "home" }
	| { kind: "notBuilt"; labelKey: MessageKey }
	| { kind: "notBuiltPlugin" };

const VIEW_LABELS: Record<Exclude<AppView, `plugin:${string}`>, MessageKey> = {
	chat: "workbench.nav.chat",
	projects: "workbench.nav.projects",
	knowledge: "workbench.nav.knowledge",
	skills: "workbench.nav.skills",
	hosts: "workbench.nav.hosts",
	bots: "workbench.nav.bots",
	memory: "memoryPage.nav",
	schedule: "schedule.nav",
};

/**
 * 侧栏导航目的地 → V2 主区。目前只搭了主页：聊天视图且当前会话为空时显示主页；
 * 当前会话已有消息（点了最近会话、或主页刚发出）时对话视图还没搭；其余入口同样是「还没搭」。
 */
export function resolveV2Route(view: AppView, showEmpty: boolean): V2Route {
	if (view.startsWith("plugin:")) return { kind: "notBuiltPlugin" };
	if (view === "chat" && showEmpty) return { kind: "home" };
	return { kind: "notBuilt", labelKey: VIEW_LABELS[view as keyof typeof VIEW_LABELS] };
}
