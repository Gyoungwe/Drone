import type { SessionMeta } from "@drone/shared";
import { useEffect, useMemo, useRef, useState } from "react";
import { BotAvatar, resolveBotAvatar } from "../../components/bots/BotAvatar";
import { ChevronRightIcon, CloseIcon, CoffeeIcon, PlusIcon, ProjectsIcon } from "../../components/icons";
import {
	type SidebarProjectGroupData,
	useSidebarSessionsData,
} from "../../components/workbench/SidebarSessions";
import { useI18nStore, useT } from "../../i18n";
import { useBotsStore } from "../../stores/bots";
import { useKnowledgeStore } from "../../stores/knowledge";
import { useProjectsStore } from "../../stores/projects";
import { useSessionsStore } from "../../stores/sessions";
import { useSettingsStore } from "../../stores/settings";
import { useUiStore } from "../../stores/ui";
import { resolveSessionBot } from "../bot-session";
import { useOnboardingStore } from "../onboarding/onboarding-model";
import { useMobileLinkPrefs } from "../settings/mobile-link-prefs";
import { useSidebarPrefs } from "../sidebar-prefs";
import { arrangeProjectGroups } from "../sidebar-projects";
import { DrawerNavEntries } from "./MobileDrawerNav";
import { useMobileNavStore } from "./use-mobile-layout";
import "./mobile-drawer.css";

const SESSIONS_PER_PROJECT = 6;
type Live = "running" | "awaiting" | undefined;

function DrawerSessionRow({
	session,
	active,
	live,
	onPick,
}: {
	session: SessionMeta;
	active: boolean;
	live: Live;
	onPick: (session: SessionMeta) => void;
}) {
	const t = useT();
	const botRows = useBotsStore((s) => s.rows);
	const sessionBot = resolveSessionBot(session.botId, botRows);
	const label = session.name ?? t("projects.untitled");
	return (
		<li>
			<button
				type="button"
				className={`v2-m-drawer-session${active ? " is-active" : ""}`}
				data-testid={`v2-m-drawer-session-${session.sessionId}`}
				aria-current={active ? "true" : undefined}
				onClick={() => onPick(session)}
			>
				{live === "running" && <span className="session-live-spin shrink-0" aria-hidden="true" />}
				{live === "awaiting" && <span className="session-live-dot shrink-0" aria-hidden="true" />}
				{sessionBot && (
					<span className="v2-m-drawer-bot" aria-hidden="true">
						<BotAvatar kind={resolveBotAvatar(sessionBot.avatar, sessionBot.name)} size={24} />
					</span>
				)}
				<span className="v2-m-drawer-session-name">{label}</span>
			</button>
		</li>
	);
}

function DrawerProjectGroup({
	group,
	open,
	onToggle,
	activeSessionId,
	liveOf,
	onPick,
}: {
	group: SidebarProjectGroupData;
	open: boolean;
	onToggle: () => void;
	activeSessionId: string | null;
	liveOf: (id: string) => Live;
	onPick: (session: SessionMeta) => void;
}) {
	const Icon = group.daily ? CoffeeIcon : ProjectsIcon;
	return (
		<div className="v2-m-drawer-group">
			<button type="button" className="v2-m-drawer-project" aria-expanded={open} onClick={onToggle}>
				<ChevronRightIcon size={12} className={`v2-m-drawer-chev${open ? " is-open" : ""}`} />
				<Icon size={14} className="shrink-0 text-ink-dim" />
				<span className="v2-m-drawer-project-name">{group.label}</span>
			</button>
			{open && group.sessions.length > 0 && (
				<ul className="v2-m-drawer-sessions">
					{group.sessions.slice(0, SESSIONS_PER_PROJECT).map((session) => (
						<DrawerSessionRow
							key={session.sessionId}
							session={session}
							active={session.sessionId === activeSessionId}
							live={liveOf(session.sessionId)}
							onPick={onPick}
						/>
					))}
				</ul>
			)}
		</div>
	);
}

function DrawerHeader({
	readonly,
	onNewTask,
	onClose,
}: {
	readonly: boolean;
	onNewTask: () => void;
	onClose: () => void;
}) {
	const t = useT();
	return (
		<header className="v2-m-drawer-head">
			<span className="v2-m-drawer-title">{t("mobileV2.drawer.title")}</span>
			<div className="v2-m-drawer-head-actions">
				{!readonly && (
					<button
						type="button"
						className="v2-m-drawer-new"
						data-testid="v2-m-drawer-new-task"
						onClick={onNewTask}
					>
						<PlusIcon size={14} />
						<span>{t("mobileV2.drawer.newTask")}</span>
					</button>
				)}
				<button
					type="button"
					className="v2-m-drawer-close"
					aria-label={t("mobileV2.drawer.close")}
					data-testid="v2-mobile-drawer-close"
					onClick={onClose}
				>
					<CloseIcon />
				</button>
			</div>
		</header>
	);
}

function DrawerFooter({ onClose }: { onClose: () => void }) {
	const t = useT();
	return (
		<footer className="v2-m-drawer-foot">
			<button
				type="button"
				className="v2-m-drawer-foot-btn"
				data-testid="v2-m-drawer-onboarding"
				onClick={() => {
					onClose();
					useOnboardingStore.getState().openModal();
				}}
			>
				{t("mobileV2.drawer.setupGuide")}
			</button>
			<button
				type="button"
				className="v2-m-drawer-foot-btn"
				data-testid="v2-m-drawer-settings"
				onClick={() => {
					onClose();
					useSettingsStore.getState().openWith("appearance");
				}}
			>
				{t("mobileV2.drawer.settings")}
			</button>
		</footer>
	);
}

function DrawerSessionsList({ onPick }: { onPick: (session: SessionMeta) => void }) {
	const t = useT();
	const language = useI18nStore((s) => s.language);
	const { running, groups, liveOf } = useSidebarSessionsData();
	const sort = useSidebarPrefs((s) => s.sort);
	const aliases = useSidebarPrefs((s) => s.aliases);
	const hidden = useSidebarPrefs((s) => s.hidden);
	const arranged = useMemo(
		() => arrangeProjectGroups(groups, { sort, aliases, hidden }, language === "zh" ? "zh-CN" : "en"),
		[groups, sort, aliases, hidden, language],
	);
	const activeSessionId = useSessionsStore((s) => s.activeSessionId);
	const activeCwd = useSessionsStore((s) => s.cwd);
	const [expanded, setExpanded] = useState<Record<string, boolean>>({});
	const isOpen = (cwd: string, index: number) => expanded[cwd] ?? (cwd === activeCwd || index < 2);
	return (
		<>
			{running.length > 0 && (
				<section className="v2-m-drawer-sec">
					<div className="v2-m-drawer-sec-title">{t("projects.running")}</div>
					<ul className="v2-m-drawer-sessions is-flat">
						{running.map((session) => (
							<DrawerSessionRow
								key={session.sessionId}
								session={session}
								active={session.sessionId === activeSessionId}
								live={liveOf(session.sessionId)}
								onPick={onPick}
							/>
						))}
					</ul>
				</section>
			)}
			<section className="v2-m-drawer-sec">
				<div className="v2-m-drawer-sec-title">{t("workbench.nav.projectsGroup")}</div>
				{arranged.length === 0 ? (
					<p className="v2-m-drawer-empty">{t("workbench.nav.projectsEmpty")}</p>
				) : (
					arranged.map((group, index) => (
						<DrawerProjectGroup
							key={group.cwd}
							group={group}
							open={isOpen(group.cwd, index)}
							onToggle={() => setExpanded((prev) => ({ ...prev, [group.cwd]: !isOpen(group.cwd, index) }))}
							activeSessionId={activeSessionId}
							liveOf={liveOf}
							onPick={onPick}
						/>
					))
				)}
			</section>
		</>
	);
}

/** 手机端左滑抽屉边栏菜单：真实项目与历史会话切换、全量工作台入口、初始化引导与设置。 */
export function MobileSidebarDrawer() {
	const t = useT();
	const open = useMobileNavStore((s) => s.drawerOpen);
	const setDrawerOpen = useMobileNavStore((s) => s.setDrawerOpen);
	const readonly = useMobileLinkPrefs((s) => s.accessMode === "readonly");
	const drawerRef = useRef<HTMLDivElement>(null);

	useEffect(() => {
		if (!open) return undefined;
		drawerRef.current?.focus();
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.key === "Escape") setDrawerOpen(false);
		};
		document.addEventListener("keydown", onKeyDown);
		return () => document.removeEventListener("keydown", onKeyDown);
	}, [open, setDrawerOpen]);

	if (!open) return null;

	const close = () => setDrawerOpen(false);
	const pickSession = (session: SessionMeta) => {
		useKnowledgeStore.getState().close();
		if (session.sessionFile) void useProjectsStore.getState().openSession(session);
		else useSessionsStore.getState().switchSession(session.sessionId);
		useUiStore.getState().setView("chat");
		useMobileNavStore.getState().setTab("chat");
		close();
	};
	const handleNewTask = () => {
		if (readonly) return;
		useKnowledgeStore.getState().close();
		useSessionsStore.getState().createDraftSession(useSessionsStore.getState().cwd ?? undefined);
		useUiStore.getState().setView("chat");
		useMobileNavStore.getState().setTab("chat");
		close();
	};

	return (
		<div className="v2-m-drawer-layer" data-testid="v2-mobile-drawer-layer">
			<button
				type="button"
				className="v2-m-drawer-scrim"
				aria-label={t("mobileV2.drawer.close")}
				data-testid="v2-mobile-drawer-scrim"
				onClick={close}
			/>
			<div
				ref={drawerRef}
				tabIndex={-1}
				className="v2-m-drawer"
				role="dialog"
				aria-modal="true"
				aria-label={t("mobileV2.drawer.title")}
				data-testid="v2-mobile-drawer"
			>
				<DrawerHeader readonly={readonly} onNewTask={handleNewTask} onClose={close} />
				<div className="v2-m-drawer-body">
					<DrawerSessionsList onPick={pickSession} />
					<DrawerNavEntries onClose={close} />
				</div>
				<DrawerFooter onClose={close} />
			</div>
		</div>
	);
}
