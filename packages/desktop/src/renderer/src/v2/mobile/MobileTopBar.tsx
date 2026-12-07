import { GearIcon, PanelLeftIcon, PlusIcon } from "../../components/icons";
import { useT } from "../../i18n";
import { initDailyDir } from "../../lib/daily";
import { basenameOf } from "../../lib/format";
import { useProjectsStore } from "../../stores/projects";
import { selectActiveSession, useSessionsStore } from "../../stores/sessions";
import { useSettingsStore } from "../../stores/settings";
import { useTranscriptStore } from "../../stores/transcript";
import { useUiStore } from "../../stores/ui";
import { RunDot } from "../conversation/ProcessBlock";
import { StatusChip, V2Button } from "../primitives";
import { useMobileLinkPrefs } from "../settings/mobile-link-prefs";
import { useMobileNavStore } from "./use-mobile-layout";

function useTopBarTitle() {
	const t = useT();
	const tab = useMobileNavStore((s) => s.tab);
	const view = useUiStore((s) => s.view);
	const activeSessionId = useSessionsStore((s) => s.activeSessionId);
	const activeSessionName = useSessionsStore((s) => selectActiveSession(s)?.name ?? null);
	const fallbackSessionName = useProjectsStore((s) =>
		activeSessionId ? (s.allSessions.find((item) => item.sessionId === activeSessionId)?.name ?? null) : null,
	);
	const hasMessages = useTranscriptStore((s) => {
		const entry = activeSessionId ? s.bySession[activeSessionId] : undefined;
		return Boolean(entry && (entry.messages.length > 0 || entry.streaming));
	});
	const streaming = useTranscriptStore((s) =>
		Boolean(activeSessionId ? s.bySession[activeSessionId]?.streaming : false),
	);
	const activeProjectName = useProjectsStore((s) => {
		const dir = s.selectedCwd;
		if (!dir) return null;
		return basenameOf(dir) || null;
	});

	const inConversation = tab === "chat" && view === "chat" && hasMessages;
	const sessionTitle =
		activeSessionName ?? fallbackSessionName ?? activeProjectName ?? t("mobileV2.topBar.defaultTitle");
	const title =
		tab === "inbox"
			? t("mobileV2.inbox.title")
			: tab === "knowledge"
				? t("mobileV2.nav.knowledge")
				: tab === "hub"
					? t("mobileV2.nav.hub")
					: view === "literature"
						? t("workbench.nav.literature")
						: view === "skills"
							? t("workbench.nav.skills")
							: view === "mobile"
								? t("mobileV2.settings.title")
								: sessionTitle;
	return { title, inConversation, streaming };
}

const coldStartDraft: { pending: Promise<void> | null } = { pending: null };

/** 手机端新建草稿任务：当前 cwd 为空时依次回退已选课题与日常空间目录，避免冷启动点击 `+` 静默无反应或连点重复建空草稿。 */
export function startMobileDraftTask(): void {
	const activate = (targetCwd: string) => {
		useSessionsStore.getState().createDraftSession(targetCwd);
		useUiStore.getState().setView("chat");
		useMobileNavStore.getState().setTab("chat");
	};
	const immediateCwd = useSessionsStore.getState().cwd ?? useProjectsStore.getState().selectedCwd;
	if (immediateCwd) {
		activate(immediateCwd);
		return;
	}
	if (coldStartDraft.pending) return;
	coldStartDraft.pending = initDailyDir()
		.then((dailyDir) => {
			if (dailyDir) activate(dailyDir);
		})
		.finally(() => {
			coldStartDraft.pending = null;
		});
}

/** 手机端安静纸墨顶栏：左侧边栏菜单按钮 + 状态点与会话/页面标题，右侧仅观察标签(按需)、退出预览、新建任务与设置。 */
export function MobileTopBar() {
	const t = useT();
	const drawerOpen = useMobileNavStore((s) => s.drawerOpen);
	const toggleDrawer = useMobileNavStore((s) => s.toggleDrawer);
	const forcedPreview = useMobileNavStore((s) => s.forcedPreview);
	const setForcedPreview = useMobileNavStore((s) => s.setForcedPreview);
	const readonly = useMobileLinkPrefs((s) => s.accessMode === "readonly");
	const { title, inConversation, streaming } = useTopBarTitle();

	const handleNewTask = () => {
		if (readonly) return;
		startMobileDraftTask();
	};

	return (
		<header className="v2-m-topbar" data-testid="v2-mobile-topbar">
			<div className="v2-m-topbar-left">
				<V2Button
					variant="ghost"
					size="touch"
					iconOnly
					className="v2-m-icon-btn"
					aria-label={t("mobileV2.topBar.openMenu")}
					title={t("mobileV2.topBar.openMenu")}
					aria-expanded={drawerOpen}
					data-testid="v2-mobile-menu-btn"
					onClick={toggleDrawer}
				>
					<PanelLeftIcon size={18} />
				</V2Button>
				{inConversation && <RunDot state={streaming ? "running" : "done"} />}
				<h1 className="v2-m-topbar-title m-0" title={title} aria-label={title}>
					{title}
				</h1>
			</div>
			<div className="v2-m-topbar-right">
				{readonly && (
					<span data-testid="v2-mobile-mode-pill">
						<StatusChip tone="warn">{t("mobileV2.topBar.modeReadonly")}</StatusChip>
					</span>
				)}
				{forcedPreview && (
					<V2Button
						variant="ghost"
						size="touch"
						iconOnly
						className="v2-m-exit-btn"
						aria-label={t("mobileV2.topBar.exitPreview")}
						title={t("mobileV2.topBar.exitPreview")}
						onClick={() => setForcedPreview(false)}
					>
						<span aria-hidden="true">×</span>
					</V2Button>
				)}
				{!readonly && (
					<V2Button
						variant="ghost"
						size="touch"
						iconOnly
						className="v2-m-icon-btn"
						aria-label={t("mobileV2.topBar.newTask")}
						title={t("mobileV2.topBar.newTask")}
						data-testid="v2-mobile-new-task"
						onClick={handleNewTask}
					>
						<PlusIcon size={18} />
					</V2Button>
				)}
				<V2Button
					variant="ghost"
					size="touch"
					iconOnly
					className="v2-m-icon-btn"
					aria-label={t("mobileV2.topBar.openSettings")}
					title={t("mobileV2.topBar.openSettings")}
					data-testid="v2-mobile-open-settings"
					onClick={() => useSettingsStore.getState().openWith("appearance")}
				>
					<GearIcon size={18} />
				</V2Button>
			</div>
		</header>
	);
}
