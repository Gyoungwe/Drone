import type { SessionMeta } from "@drone/shared";
import { useEffect, useRef } from "react";
import { BotAvatar, resolveBotAvatar } from "../../components/bots/BotAvatar";
import { ChevronRightIcon, CloseIcon, CoffeeIcon, PlusIcon, ProjectsIcon } from "../../components/icons";
import { useDialogLayer } from "../../components/ui/dialog-stack";
import type { SidebarProjectGroupData } from "../../components/workbench/SidebarSessions";
import { useT } from "../../i18n";
import { useBotsStore } from "../../stores/bots";
import { useKnowledgeStore } from "../../stores/knowledge";
import { useSettingsStore } from "../../stores/settings";
import { resolveSessionBot } from "../bot-session";
import { useOnboardingStore } from "../onboarding/onboarding-model";
import { V2Button } from "../primitives";
import { openSidebarSession } from "../session-navigation";
import { useMobileLinkPrefs } from "../settings/mobile-link-prefs";
import { useArrangedSidebarProjects } from "../use-arranged-sidebar-projects";
import { DrawerNavEntries } from "./MobileDrawerNav";
import { startMobileDraftTask } from "./MobileTopBar";
import { useMobileNavStore } from "./use-mobile-layout";
import "./mobile.css";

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
					<V2Button
						variant="secondary"
						size="touch"
						className="v2-m-drawer-new"
						data-testid="v2-m-drawer-new-task"
						onClick={onNewTask}
					>
						<PlusIcon size={14} />
						<span>{t("mobileV2.drawer.newTask")}</span>
					</V2Button>
				)}
				<V2Button
					variant="ghost"
					size="touch"
					iconOnly
					className="v2-m-drawer-close"
					aria-label={t("mobileV2.drawer.close")}
					data-testid="v2-mobile-drawer-close"
					onClick={onClose}
				>
					<CloseIcon />
				</V2Button>
			</div>
		</header>
	);
}

function DrawerFooter({ onClose }: { onClose: () => void }) {
	const t = useT();
	return (
		<footer className="v2-m-drawer-foot">
			<V2Button
				variant="secondary"
				size="touch"
				className="v2-m-drawer-foot-btn"
				data-testid="v2-m-drawer-onboarding"
				onClick={() => {
					onClose();
					useOnboardingStore.getState().openModal();
				}}
			>
				{t("mobileV2.drawer.setupGuide")}
			</V2Button>
			<V2Button
				variant="secondary"
				size="touch"
				className="v2-m-drawer-foot-btn"
				data-testid="v2-m-drawer-settings"
				onClick={() => {
					onClose();
					useSettingsStore.getState().openWith("appearance");
				}}
			>
				{t("mobileV2.drawer.settings")}
			</V2Button>
		</footer>
	);
}

function DrawerSessionsList({ onPick }: { onPick: (session: SessionMeta) => void }) {
	const t = useT();
	const { running, arranged, liveOf, activeSessionId, isOpen, toggleOpen } = useArrangedSidebarProjects();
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
							onToggle={() => toggleOpen(group.cwd, index)}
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

/** 手机端左滑抽屉边栏菜单（原生 <dialog closedby="any"> + Top Layer）：项目/会话、工作台入口、引导与设置。 */
function OpenMobileDrawer({ onClose }: { onClose: () => void }) {
	const t = useT();
	const readonly = useMobileLinkPrefs((s) => s.accessMode === "readonly");
	const dialogRef = useRef<HTMLDialogElement>(null);
	const closingByCleanupRef = useRef(false);
	const closingRef = useRef(false);
	const close = () => {
		if (closingRef.current) return;
		closingRef.current = true;
		queueMicrotask(() => {
			closingRef.current = false;
		});
		onClose();
	};
	useDialogLayer(close);

	useEffect(() => {
		const el = dialogRef.current;
		if (!el) return;
		closingByCleanupRef.current = false;
		if (!el.open && el.isConnected) {
			if (typeof el.showModal === "function") el.showModal();
			else el.setAttribute("open", "");
		}
		el.focus();
		return () => {
			closingByCleanupRef.current = true;
			if (el.open && typeof el.close === "function") el.close();
			else el.removeAttribute("open");
		};
	}, []);

	const pickSession = (session: SessionMeta) => {
		openSidebarSession(session, {
			onAfterSwitch: () => useMobileNavStore.getState().setTab("chat"),
		});
		close();
	};
	const handleNewTask = () => {
		if (readonly) return;
		useKnowledgeStore.getState().close();
		startMobileDraftTask();
		close();
	};

	return (
		<dialog
			ref={dialogRef}
			tabIndex={-1}
			closedby="any"
			className="v2-m-drawer"
			aria-label={t("mobileV2.drawer.title")}
			data-testid="v2-mobile-drawer"
			onCancel={(event) => {
				event.preventDefault();
				close();
			}}
			onClose={(event) => {
				if (closingByCleanupRef.current) return;
				if (typeof event.currentTarget.showModal === "function" && event.currentTarget.open) return;
				close();
			}}
		>
			<DrawerHeader readonly={readonly} onNewTask={handleNewTask} onClose={close} />
			<div className="v2-m-drawer-body">
				<DrawerSessionsList onPick={pickSession} />
				<DrawerNavEntries onClose={close} />
			</div>
			<DrawerFooter onClose={close} />
		</dialog>
	);
}

export function MobileSidebarDrawer() {
	const open = useMobileNavStore((s) => s.drawerOpen);
	const setDrawerOpen = useMobileNavStore((s) => s.setDrawerOpen);
	if (!open) return null;
	return <OpenMobileDrawer onClose={() => setDrawerOpen(false)} />;
}
