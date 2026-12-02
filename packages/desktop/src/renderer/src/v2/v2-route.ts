import type { MessageKey } from "../i18n";
import type { AppView } from "../stores/ui";

/** V2 主区要显示什么：已搭好的积木，或「还没搭」页（带目的地名称的文案键 / 插件标题）。 */
export type V2Route =
	| { kind: "home" }
	| { kind: "conversation" }
	| { kind: "bots" }
	| { kind: "skills" }
	| { kind: "schedule" }
	| { kind: "hosts" }
	| { kind: "knowledge"; layer: "knowledge" | "memory" }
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
 * 侧栏导航目的地 → V2 主区。聊天视图：当前会话为空显示主页，已有消息（点了最近会话、或主页刚发出）
 * 显示会话页；其余入口是「还没搭」。
 */
export function resolveV2Route(view: AppView, showEmpty: boolean): V2Route {
	if (view.startsWith("plugin:")) return { kind: "notBuiltPlugin" };
	if (view === "chat") return showEmpty ? { kind: "home" } : { kind: "conversation" };
	if (view === "bots") return { kind: "bots" };
	if (view === "skills") return { kind: "skills" };
	if (view === "schedule") return { kind: "schedule" };
	if (view === "hosts") return { kind: "hosts" };
	// 知识库与记忆合成一页（三层：知识库 / Wiki / 记忆）；旧「记忆」入口进同一页的记忆层
	if (view === "knowledge") return { kind: "knowledge", layer: "knowledge" };
	if (view === "memory") return { kind: "knowledge", layer: "memory" };
	return { kind: "notBuilt", labelKey: VIEW_LABELS[view as keyof typeof VIEW_LABELS] };
}
