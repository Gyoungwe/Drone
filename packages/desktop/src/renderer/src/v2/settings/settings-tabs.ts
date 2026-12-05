import type { SettingsCategory } from "../../stores/settings";

/** V2 设置三类：外观 / 模型提供商 / 关于（手机互联已升格为左侧栏一级整页入口） */
export type V2SettingsTab = "appearance" | "providers" | "about";
export const V2_SETTINGS_TABS: readonly V2SettingsTab[] = ["appearance", "providers", "about"];

/**
 * 旧设置分类 → V2 分页（openWith 的调用方不用改）。通用并入外观（语言在外观里）；
 * 权限、插件、技能、MCP、知识库、Zotero、主机等挪去「技能与连接」，返回 moved 供页面说明去向。
 */
export function resolveSettingsTab(category: SettingsCategory): {
	tab: V2SettingsTab;
	moved?: SettingsCategory;
} {
	if (category === "general" || category === "appearance") return { tab: "appearance" };
	if (category === "models") return { tab: "providers" };
	if (category === "about") return { tab: "about" };
	return { tab: "appearance", moved: category };
}
