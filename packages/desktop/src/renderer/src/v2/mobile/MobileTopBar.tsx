import { PanelLeftIcon } from "../../components/icons";
import { useT } from "../../i18n";
import { initDailyDir } from "../../lib/daily";
import { useProjectsStore } from "../../stores/projects";
import { useSessionsStore } from "../../stores/sessions";
import { useSettingsStore } from "../../stores/settings";
import { useTranscriptStore } from "../../stores/transcript";
import { useUiStore } from "../../stores/ui";
import { RunDot } from "../conversation/ProcessBlock";
import { useMobileLinkPrefs } from "../settings/mobile-link-prefs";
import { useMobileNavStore } from "./use-mobile-layout";

function PlusGlyph() {
	return (
		<svg
			width="18"
			height="18"
			viewBox="0 0 24 24"
			fill="none"
			stroke="currentColor"
			strokeWidth="1.8"
			strokeLinecap="round"
			aria-hidden="true"
		>
			<line x1="12" y1="5" x2="12" y2="19" />
			<line x1="5" y1="12" x2="19" y2="12" />
		</svg>
	);
}

function GearGlyph() {
	return (
		<svg
			width="18"
			height="18"
			viewBox="0 0 24 24"
			fill="none"
			stroke="currentColor"
			strokeWidth="1.7"
			strokeLinecap="round"
			strokeLinejoin="round"
			aria-hidden="true"
		>
			<circle cx="12" cy="12" r="3.2" />
			<path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l-.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.08a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51h.08a1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.08a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
		</svg>
	);
}

function useTopBarTitle() {
	const t = useT();
	const tab = useMobileNavStore((s) => s.tab);
	const view = useUiStore((s) => s.view);
	const activeSessionId = useSessionsStore((s) => s.activeSessionId);
	const activeSessionName = useSessionsStore((s) =>
		s.activeSessionId
			? (s.sessions.find((item) => item.sessionId === s.activeSessionId)?.name ?? null)
			: null,
	);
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
		return dir.split(/[\\/]/).findLast(Boolean) ?? null;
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
				<button
					type="button"
					className="v2-m-icon-btn"
					aria-label={t("mobileV2.topBar.openMenu")}
					title={t("mobileV2.topBar.openMenu")}
					aria-expanded={drawerOpen}
					data-testid="v2-mobile-menu-btn"
					onClick={toggleDrawer}
				>
					<PanelLeftIcon size={18} />
				</button>
				{inConversation && <RunDot state={streaming ? "running" : "done"} />}
				<span className="v2-m-topbar-title">{title}</span>
			</div>
			<div className="v2-m-topbar-right">
				{readonly && (
					<span className="v2-m-readonly-tag" data-testid="v2-mobile-mode-pill">
						{t("mobileV2.topBar.modeReadonly")}
					</span>
				)}
				{forcedPreview && (
					<button
						type="button"
						className="v2-m-exit-btn"
						aria-label={t("mobileV2.topBar.exitPreview")}
						title={t("mobileV2.topBar.exitPreview")}
						onClick={() => setForcedPreview(false)}
					>
						<span aria-hidden="true">×</span>
					</button>
				)}
				{!readonly && (
					<button
						type="button"
						className="v2-m-icon-btn"
						aria-label={t("mobileV2.topBar.newTask")}
						title={t("mobileV2.topBar.newTask")}
						data-testid="v2-mobile-new-task"
						onClick={handleNewTask}
					>
						<PlusGlyph />
					</button>
				)}
				<button
					type="button"
					className="v2-m-icon-btn"
					aria-label={t("mobileV2.topBar.openSettings")}
					title={t("mobileV2.topBar.openSettings")}
					data-testid="v2-mobile-open-settings"
					onClick={() => useSettingsStore.getState().openWith("appearance")}
				>
					<GearGlyph />
				</button>
			</div>
		</header>
	);
}
