import { useEffect } from "react";
import { BotModeView, isBotModeView } from "./components/bots/BotModeView";
import { ChatMain } from "./components/chat/ChatMain";
import { InlineAskCard } from "./components/chat/InlineAskCard";
import { ComposerStatusBar } from "./components/composer/ComposerStatusBar";
import { PageResourcePreview } from "./components/diff/PageResourcePreview";
import { KnowledgeUiRoot } from "./components/knowledge/KnowledgeUiRoot";
import { KnowledgeView } from "./components/knowledge/KnowledgeView";
import { ComputePane } from "./components/panel/ComputePane";
import { ContextPanel } from "./components/panel/ContextPanel";
import { ProjectPage } from "./components/projects/ProjectPage";
import { SearchPalette } from "./components/search/SearchPalette";
import { ApprovalDock } from "./components/session/ApprovalDock";
import { AskDialog } from "./components/session/AskDialog";
import { SessionTabBar } from "./components/session/SessionTabBar";
import { TrustDialog } from "./components/session/TrustDialog";
import { SettingsDialog } from "./components/settings/SettingsDialog";
import { Toaster } from "./components/Toaster";
import { ExampleTaskDialog } from "./components/tasks/ExampleTaskDialog";
import { ContextMenuHost } from "./components/ui/ContextMenu";
import { PageShell } from "./components/ui/PageHeader";
import { SkillsConnectionsView } from "./components/workbench/SkillsConnectionsView";
import { WorkbenchNav } from "./components/workbench/WorkbenchNav";
import { useAppBootstrap } from "./hooks/use-app-bootstrap";
import { useConfirmRequests } from "./hooks/use-confirm-requests";
import { useDesktopCommands } from "./hooks/use-desktop-commands";
import { useAutoPreviewWrites } from "./hooks/use-run-attention";
import { isPluginEntryId, PluginEntryHost, usePluginEntries } from "./plugins/PluginRegions";
import { RegionHost } from "./plugins/RegionHost";
import { UI_REGIONS } from "./plugins/slots";
import { useSessionsStore } from "./stores/sessions";
import { backgroundImageUrl, useThemeStore } from "./stores/theme";
import { useTranscriptStore } from "./stores/transcript";
import { useUiStore } from "./stores/ui";

/**
 * 压缩后 UI 历史保留：SDK compaction 只裁剪 LLM 上下文（agent.state.messages），
 * 会话树 jsonl 完整；UI 消息流不再在 `compaction_end` 后用 getSessionMessages 整体
 * 重置（曾把 1334 条历史瞬间换成 662 条裁剪版），只让 reducer 追加分界线 system
 * 消息——历史/fork/recall 依旧基于完整分支。
 */

export default function App() {
	const activeSessionId = useSessionsStore((s) => s.activeSessionId);
	const view = useUiStore((s) => s.view);
	// 插件全屏视图（rail.view，挂钩 4）：插件被禁用/卸载后若仍处于该视图，回到聊天
	const pluginViews = usePluginEntries(UI_REGIONS.RailView);
	const pluginView = pluginViews.find((entry) => entry.id === view);
	useEffect(() => {
		if (isPluginEntryId(view) && !pluginView) useUiStore.getState().setView("chat");
	}, [view, pluginView]);
	// 订阅收敛为原始值（selector 返回 boolean → 仅在值翻转时重渲染）：App 子树（TabBar/MessageList/
	// TodoPanel/DiffSidebar/…）无 memo，若订阅 transcript 对象会随每条流式 delta 全量级联重渲染
	const showEmpty = useTranscriptStore((s) => {
		const entry = activeSessionId ? s.bySession[activeSessionId] : undefined;
		return !entry || (entry.messages.length === 0 && !entry.streaming);
	});
	// P9：简单问询进对话流内联卡，复杂题（方案投影 / 授权 / 预览选项）仍走 AskDialog 抽屉
	const { inlineAsk, drawerAsks, sessionAsks, trustRequests, respondAsk, respondTrust, askReceivedTime } =
		useConfirmRequests(activeSessionId);
	useAutoPreviewWrites();
	useDesktopCommands();
	useAppBootstrap(activeSessionId);

	const bgImage = useThemeStore((s) => s.background.image);
	const bgDim = useThemeStore((s) => s.background.dim);

	return (
		<div className="relative h-full">
			{bgImage && (
				<>
					<div className="app-bg" style={{ backgroundImage: `url("${backgroundImageUrl(bgImage)}")` }} />
					<div className="app-bg-scrim" style={{ opacity: bgDim }} />
				</>
			)}
			{/* 背景贡献层：与自定义背景图同层同规则（z-0，界面默认不透明时不可见），内容列（z-10）之前 */}
			<RegionHost region={UI_REGIONS.AppBackground} />
			<div className="relative z-10 flex h-full flex-col">
				<SessionTabBar />
				{/* 固定三栏：左导航（56px）· 主区 · 右侧上下文面板（chat 视图，push 式收展）。
				    知识库 / 空间 是主区全屏视图，不再叠弹窗。 */}
				<div className="app-frame relative flex min-h-0 flex-1">
					<WorkbenchNav />
					{view === "projects" ? (
						<div className="page-fade min-h-0 min-w-0 flex-1">
							<ProjectPage />
						</div>
					) : view === "knowledge" ? (
						<div className="page-fade flex min-h-0 min-w-0 flex-1 flex-col">
							<KnowledgeView />
						</div>
					) : view === "skills" ? (
						<SkillsConnectionsView />
					) : isBotModeView(view) ? (
						<BotModeView view={view} />
					) : view === "hosts" ? (
						<PageShell testId="hosts-view">
							<ComputePane page />
						</PageShell>
					) : pluginView ? (
						<div className="page-fade min-h-0 min-w-0 flex-1">
							<PluginEntryHost entry={pluginView} />
						</div>
					) : (
						<>
							{/* U2：主区浮卡包住消息区 + 输入框（浅/深统一），外层为 --sidebar 底 */}
							<div className="main-float page-fade relative flex min-w-0 flex-1 flex-col">
								<main className="relative min-h-0 flex-1">
									<ChatMain showEmpty={showEmpty} />
									{/* 聊天区四角贡献层（TodoPanel 悬浮胶囊已并入右侧面板「任务」页签） */}
									<RegionHost region={UI_REGIONS.CornerTopLeft} />
									<RegionHost region={UI_REGIONS.CornerTopRight} />
									<RegionHost region={UI_REGIONS.CornerBottomLeft} />
									<RegionHost region={UI_REGIONS.CornerBottomRight} />
								</main>
								{inlineAsk && (
									<div className="inline-ask-dock">
										<InlineAskCard
											key={inlineAsk.id}
											request={inlineAsk}
											receivedAt={askReceivedTime(inlineAsk.id)}
											onRespond={respondAsk}
										/>
									</div>
								)}
								{!showEmpty && <ComposerStatusBar pendingAsks={sessionAsks} />}
								<ApprovalDock sessionId={activeSessionId} hideComposer={showEmpty} />
							</div>
							<ContextPanel />
						</>
					)}
					<PageResourcePreview />
				</div>
			</div>
			{/* 悬浮贡献层：内容列之后、设置弹窗之前（z-20 < z-40，插件层永在弹窗之下） */}
			<RegionHost region={UI_REGIONS.AppOverlay} />
			<SettingsDialog />
			<SearchPalette />
			<ContextMenuHost />
			<KnowledgeUiRoot />
			<AskDialog requests={drawerAsks} onRespond={respondAsk} />
			<TrustDialog requests={trustRequests} onRespond={respondTrust} />
			<ExampleTaskDialog />
			<Toaster />
		</div>
	);
}
