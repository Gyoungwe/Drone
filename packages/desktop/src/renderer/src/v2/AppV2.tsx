import { useEffect } from "react";
import { KnowledgeUiRoot } from "../components/knowledge/KnowledgeUiRoot";
import { ExampleTaskDialog } from "../components/tasks/ExampleTaskDialog";
import { WorkbenchNav } from "../components/workbench/WorkbenchNav";
import { useAppBootstrap } from "../hooks/use-app-bootstrap";
import { useT } from "../i18n";
import { usePluginEntries } from "../plugins/PluginRegions";
import { UI_REGIONS } from "../plugins/slots";
import { useSessionsStore } from "../stores/sessions";
import { useTranscriptStore } from "../stores/transcript";
import { useUiStore } from "../stores/ui";
import { ConfirmLayer } from "./blocks/ConfirmLayer";
import { ConversationBlock } from "./blocks/ConversationBlock";
import { DialogLayer } from "./blocks/DialogLayer";
import { HomeBlock } from "./blocks/HomeBlock";
import { NotBuiltBlock } from "./blocks/NotBuiltBlock";
import { SettingsButton } from "./blocks/SettingsButton";
import { SidebarProjects } from "./blocks/SidebarProjects";
import { ToastStack } from "./blocks/ToastStack";
import { BotSettingsView } from "./bots/BotSettingsView";
import { HostsView } from "./hosts/HostsView";
import { KnowledgeMemoryView } from "./knowledge/KnowledgeMemoryView";
import { SchedulePage } from "./schedule/SchedulePage";
import { SettingsSheet } from "./settings/SettingsSheet";
import { useApplyV2Prefs } from "./settings/v2-prefs";
import { SkillsView } from "./skills/SkillsView";
import { resolveV2Route } from "./v2-route";
import "./v2.css";
import "./popups.css";
import "./sidebar.css";

/** 主区：按侧栏目的地显示已搭好的积木，没搭的显示「还没搭」页。 */
function V2Main({ activeSessionId }: { activeSessionId: string | null }) {
	const t = useT();
	const view = useUiStore((s) => s.view);
	// 只订阅布尔值，避免流式 delta 让整棵树重渲染
	const showEmpty = useTranscriptStore((s) => {
		const entry = activeSessionId ? s.bySession[activeSessionId] : undefined;
		return !entry || (entry.messages.length === 0 && !entry.streaming);
	});
	const pluginTitle = usePluginEntries(UI_REGIONS.RailView).find((entry) => entry.id === view)?.title;
	const route = resolveV2Route(view, showEmpty);
	if (route.kind === "home") return <HomeBlock />;
	if (route.kind === "conversation") return <ConversationBlock />;
	if (route.kind === "bots") return <BotSettingsView />;
	if (route.kind === "skills") return <SkillsView />;
	if (route.kind === "schedule") return <SchedulePage />;
	if (route.kind === "hosts") return <HostsView />;
	if (route.kind === "knowledge") return <KnowledgeMemoryView key={route.layer} initialLayer={route.layer} />;
	const name = route.kind === "notBuilt" ? t(route.labelKey) : (pluginTitle ?? t("workbench.nav.extensions"));
	return <NotBuiltBlock name={name} />;
}

/**
 * V2 外壳：顶部拖动条 + 左侧边栏（直接复用旧界面 WorkbenchNav）+ 主区 + 确认层。积木放 blocks/ 逐步加。
 * 启动链路与旧界面共用（useAppBootstrap，含开屏就绪信号）；
 * 设置 / 示例任务 / 知识库弹层 / 提示条 / V2 弹层（右键菜单 + 输入与确认弹窗）是侧栏与主页会打开的全局宿主。
 */
export function AppV2() {
	const activeSessionId = useSessionsStore((s) => s.activeSessionId);
	useAppBootstrap(activeSessionId);
	useApplyV2Prefs();
	// 弹层换肤范围：portal 到 body 的弹窗也要吃到 V2 样式（popups.css 用 :root[data-ui="v2"]）
	useEffect(() => {
		document.documentElement.dataset.ui = "v2";
		return () => {
			delete document.documentElement.dataset.ui;
		};
	}, []);
	return (
		<div className="v2-canvas" data-testid="app-v2">
			<div className="v2-drag-bar" />
			<div className="v2-frame">
				<WorkbenchNav
					counts={false}
					mergeMemory
					sessions={<SidebarProjects />}
					account={<SettingsButton />}
				/>
				<main className="v2-stage">
					<V2Main activeSessionId={activeSessionId} />
					<ConfirmLayer sessionId={activeSessionId} />
				</main>
			</div>
			<SettingsSheet version={import.meta.env.DRONE_VERSION} />
			<ExampleTaskDialog />
			<KnowledgeUiRoot />
			<DialogLayer />
			<ToastStack />
		</div>
	);
}
