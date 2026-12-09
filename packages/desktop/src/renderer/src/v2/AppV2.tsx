import { lazy, Suspense, useEffect, useState } from "react";
import { WorkbenchNav } from "../components/workbench/WorkbenchNav";
import { useAppBootstrap } from "../hooks/use-app-bootstrap";
import { useT } from "../i18n";
import { useKnowledgeStore } from "../stores/knowledge";
import { useSessionsStore } from "../stores/sessions";
import { useTranscriptStore } from "../stores/transcript";
import { useUiStore } from "../stores/ui";
import { ConfirmLayer } from "./blocks/ConfirmLayer";
import { ConversationBlock } from "./blocks/ConversationBlock";
import { DialogLayer } from "./blocks/DialogLayer";
import { HomeBlock } from "./blocks/HomeBlock";
import { SessionSearchModal } from "./blocks/SessionSearchModal";
import { SettingsButton } from "./blocks/SettingsButton";
import { SidebarProjects } from "./blocks/SidebarProjects";
import { ToastStack } from "./blocks/ToastStack";
import { MobileSidebarDrawer } from "./mobile/MobileSidebarDrawer";
import { MobileTabBar } from "./mobile/MobileTabBar";
import { MobileTopBar } from "./mobile/MobileTopBar";
import { useIsMobileLayout, useMobileNavStore } from "./mobile/use-mobile-layout";
import { OnboardingModal } from "./onboarding/OnboardingModal";
import { useOnboardingStore } from "./onboarding/onboarding-model";
import { useMobileLinkPrefs } from "./settings/mobile-link-prefs";
import { SettingsSheet } from "./settings/SettingsSheet";
import { useApplyV2Prefs } from "./settings/v2-prefs";
import { ConfirmHostProvider } from "./shell/WorkbenchShell";
import { WorkbenchStatusBar } from "./shell/WorkbenchStatusBar";
import { resolveV2Route } from "./v2-route";

const BotSettingsView = lazy(() =>
	import("./bots/BotSettingsView").then((m) => ({ default: m.BotSettingsView })),
);
const HostsView = lazy(() => import("./hosts/HostsView").then((m) => ({ default: m.HostsView })));
const KnowledgeMemoryView = lazy(() =>
	import("./knowledge/KnowledgeMemoryView").then((m) => ({ default: m.KnowledgeMemoryView })),
);
const LiteratureView = lazy(() =>
	import("./literature/LiteratureView").then((m) => ({ default: m.LiteratureView })),
);
const MobileHubView = lazy(() =>
	import("./mobile/MobileHubView").then((m) => ({ default: m.MobileHubView })),
);
const MobileInboxView = lazy(() =>
	import("./mobile/MobileInboxView").then((m) => ({ default: m.MobileInboxView })),
);
const ProjectsView = lazy(() => import("./projects/ProjectsView").then((m) => ({ default: m.ProjectsView })));
const SchedulePage = lazy(() => import("./schedule/SchedulePage").then((m) => ({ default: m.SchedulePage })));
const MobileLinkView = lazy(() =>
	import("./settings/MobileLinkTab").then((m) => ({ default: m.MobileLinkView })),
);
const SkillsView = lazy(() => import("./skills/SkillsView").then((m) => ({ default: m.SkillsView })));

import "./v2.css";
import "./popups.css";
import "./sidebar.css";
import "./window-adaptive.css";
import "./mobile/mobile.css";
import "./mobile/mobile-pages.css";

/** 主区：按侧栏目的地显示对应积木。 */
function V2Main({ activeSessionId }: { activeSessionId: string | null }) {
	const view = useUiStore((s) => s.view);
	// 只订阅布尔值，避免流式 delta 让整棵树重渲染
	const showEmpty = useTranscriptStore((s) => {
		const entry = activeSessionId ? s.bySession[activeSessionId] : undefined;
		return !entry || (entry.messages.length === 0 && !entry.streaming && !entry.agentActive);
	});
	const knowledgeLayer = useKnowledgeStore((s) => s.targetLayer);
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
	const [searchOpen, setSearchOpen] = useState(false);
	useAppBootstrap();
	useApplyV2Prefs();
	useEffect(() => {
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.isComposing || event.repeat) return;
			if (
				(event.metaKey || event.ctrlKey) &&
				!event.altKey &&
				!event.shiftKey &&
				event.key.toLowerCase() === "k"
			) {
				event.preventDefault();
				setSearchOpen((open) => !open);
			}
		};
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, []);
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
							<Suspense fallback={null}>
								{view === "literature" ? (
									<LiteratureView />
								) : mobileTab === "inbox" ? (
									<MobileInboxView />
								) : mobileTab === "hub" ? (
									<MobileHubView />
								) : (
									<V2Main activeSessionId={activeSessionId} />
								)}
							</Suspense>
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
								<Suspense fallback={null}>
									<V2Main activeSessionId={activeSessionId} />
								</Suspense>
								<ConfirmLayer sessionId={activeSessionId} />
							</main>
						</ConfirmHostProvider>
					</div>
					<WorkbenchStatusBar />
				</>
			)}
			<SettingsSheet version={import.meta.env.DRONE_VERSION} />
			<OnboardingModal />
			<SessionSearchModal open={searchOpen} onClose={() => setSearchOpen(false)} />
			<DialogLayer />
			<ToastStack />
		</div>
	);
}
