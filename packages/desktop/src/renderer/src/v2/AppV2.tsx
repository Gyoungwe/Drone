import { useEffect } from "react";
import { ExampleTaskDialog } from "../components/tasks/ExampleTaskDialog";
import { WorkbenchNav } from "../components/workbench/WorkbenchNav";
import { useAppBootstrap } from "../hooks/use-app-bootstrap";
import { useT } from "../i18n";
import { useSessionsStore } from "../stores/sessions";
import { useTranscriptStore } from "../stores/transcript";
import { useUiStore } from "../stores/ui";
import { ConfirmLayer } from "./blocks/ConfirmLayer";
import { ConversationBlock } from "./blocks/ConversationBlock";
import { DialogLayer } from "./blocks/DialogLayer";
import { HomeBlock } from "./blocks/HomeBlock";
import { SettingsButton } from "./blocks/SettingsButton";
import { SidebarProjects } from "./blocks/SidebarProjects";
import { ToastStack } from "./blocks/ToastStack";
import { BotSettingsView } from "./bots/BotSettingsView";
import { HostsView } from "./hosts/HostsView";
import { KnowledgeMemoryView } from "./knowledge/KnowledgeMemoryView";
import { useKnowledgeTarget } from "./knowledge/memory-target";
import { LiteratureView } from "./literature/LiteratureView";
import { MobileHubView } from "./mobile/MobileHubView";
import { MobileInboxView } from "./mobile/MobileInboxView";
import { MobileSidebarDrawer } from "./mobile/MobileSidebarDrawer";
import { MobileTabBar } from "./mobile/MobileTabBar";
import { MobileTopBar } from "./mobile/MobileTopBar";
import { useIsMobileLayout, useMobileNavStore } from "./mobile/use-mobile-layout";
import { OnboardingModal } from "./onboarding/OnboardingModal";
import { useOnboardingStore } from "./onboarding/onboarding-model";
import { ProjectsView } from "./projects/ProjectsView";
import { SchedulePage } from "./schedule/SchedulePage";
import { MobileLinkView } from "./settings/MobileLinkTab";
import { useMobileLinkPrefs } from "./settings/mobile-link-prefs";
import { SettingsSheet } from "./settings/SettingsSheet";
import { useApplyV2Prefs } from "./settings/v2-prefs";
import { ConfirmHostProvider } from "./shell/WorkbenchShell";
import { SkillsView } from "./skills/SkillsView";
import { resolveV2Route } from "./v2-route";
import "./v2.css";
import "./popups.css";
import "./sidebar.css";
import "./window-adaptive.css";
import "./mobile/mobile.css";
import "./mobile/mobile-pages.css";
import "./mobile/mobile-overflow.css";

/** 主区：按侧栏目的地显示对应积木。 */
function V2Main({ activeSessionId }: { activeSessionId: string | null }) {
	const view = useUiStore((s) => s.view);
	// 只订阅布尔值，避免流式 delta 让整棵树重渲染
	const showEmpty = useTranscriptStore((s) => {
		const entry = activeSessionId ? s.bySession[activeSessionId] : undefined;
		return !entry || (entry.messages.length === 0 && !entry.streaming);
	});
	const knowledgeLayer = useKnowledgeTarget((s) => s.layer);
	const route = resolveV2Route(view, showEmpty, knowledgeLayer);
	if (route.kind === "home") return <HomeBlock />;
	if (route.kind === "conversation") return <ConversationBlock />;
	if (route.kind === "bots") return <BotSettingsView />;
	if (route.kind === "skills") return <SkillsView />;
	if (route.kind === "schedule") return <SchedulePage />;
	if (route.kind === "mobile") return <MobileLinkView />;
	if (route.kind === "hosts") return <HostsView />;
	if (route.kind === "projects") return <ProjectsView />;
	if (route.kind === "literature") return <LiteratureView />;
	return <KnowledgeMemoryView key={route.layer} initialLayer={route.layer} />;
}

function OnboardingTriggerButton() {
	const t = useT();
	const open = useOnboardingStore((s) => s.open);
	const label = t("workbench.nav.setupGuide");
	return (
		<button
			type="button"
			className={`workbench-nav-item${open ? " is-active" : ""}`}
			aria-haspopup="dialog"
			aria-label={label}
			title={label}
			data-testid="v2-onboarding-trigger"
			onClick={() => useOnboardingStore.getState().openModal()}
		>
			<svg
				width="17"
				height="17"
				viewBox="0 0 24 24"
				fill="none"
				stroke="currentColor"
				strokeWidth="1.75"
				strokeLinecap="round"
				strokeLinejoin="round"
				aria-hidden="true"
			>
				<circle cx="12" cy="12" r="9" />
				<polygon points="16.24 7.76 14.12 14.12 7.76 16.24 9.88 9.88 16.24 7.76" />
			</svg>
			<span>{label}</span>
		</button>
	);
}

/**
 * V2 外壳：顶部拖动条 + 左侧边栏（直接复用旧界面 WorkbenchNav）+ 主区 + 确认层。积木放 blocks/ 逐步加。
 * 启动链路见 useAppBootstrap（不加载插件界面代码）；
 * 设置 / 示例任务 / 知识库弹层 / 提示条 / V2 弹层（右键菜单 + 输入与确认弹窗）是侧栏与主页会打开的全局宿主。
 */
export function AppV2() {
	const activeSessionId = useSessionsStore((s) => s.activeSessionId);
	const view = useUiStore((s) => s.view);
	const isMobile = useIsMobileLayout();
	const mobileReadonly = useMobileLinkPrefs((s) => s.accessMode === "readonly");
	const mobileTab = useMobileNavStore((s) => s.tab);
	const syncFromUiView = useMobileNavStore((s) => s.syncFromUiView);
	useAppBootstrap();
	useApplyV2Prefs();
	useEffect(() => {
		if (isMobile) syncFromUiView(view);
	}, [isMobile, view, syncFromUiView]);
	// 弹层换肤范围：portal 到 body 的弹窗也要吃到 V2 样式（popups.css 用 :root[data-ui="v2"]）
	useEffect(() => {
		document.documentElement.dataset.ui = "v2";
		return () => {
			delete document.documentElement.dataset.ui;
		};
	}, []);
	return (
		<div
			className={`v2-canvas${isMobile ? " is-mobile" : ""}${isMobile && mobileReadonly ? " is-readonly" : ""}`}
			data-testid="app-v2"
		>
			{isMobile ? (
				<>
					<MobileTopBar />
					<ConfirmHostProvider>
						<main className="v2-m-stage">
							{view === "literature" ? (
								<LiteratureView />
							) : mobileTab === "inbox" ? (
								<MobileInboxView />
							) : mobileTab === "hub" ? (
								<MobileHubView />
							) : (
								<V2Main activeSessionId={activeSessionId} />
							)}
							{!mobileReadonly && <ConfirmLayer sessionId={activeSessionId} />}
						</main>
					</ConfirmHostProvider>
					<MobileTabBar />
					<MobileSidebarDrawer />
				</>
			) : (
				<>
					<div className="v2-drag-bar" />
					<div className="v2-frame">
						<WorkbenchNav
							sessions={<SidebarProjects />}
							footerAction={<OnboardingTriggerButton />}
							account={<SettingsButton />}
						/>
						<ConfirmHostProvider>
							<main className="v2-stage">
								<V2Main activeSessionId={activeSessionId} />
								<ConfirmLayer sessionId={activeSessionId} />
							</main>
						</ConfirmHostProvider>
					</div>
				</>
			)}
			<SettingsSheet version={import.meta.env.DRONE_VERSION} />
			<OnboardingModal />
			<ExampleTaskDialog />
			<DialogLayer />
			<ToastStack />
		</div>
	);
}
