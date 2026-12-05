import { type ReactNode, useEffect, useState } from "react";
import { useT } from "../../i18n";
import { useKnowledgeStore } from "../../stores/knowledge";
import { useSessionsStore } from "../../stores/sessions";
import { type SettingsCategory, useSettingsStore } from "../../stores/settings";
import { type AppView, useUiStore } from "../../stores/ui";
import {
	clampSidebarWidth,
	DEFAULT_SIDEBAR_WIDTH,
	MAX_SIDEBAR_WIDTH,
	MIN_SIDEBAR_WIDTH,
	readInitialSidebarCollapsed,
	readInitialSidebarWidth,
	SIDEBAR_AUTO_COLLAPSE_BREAKPOINT,
	useHorizontalResize,
	writeSidebarCollapsed,
	writeSidebarWidth,
} from "../../v2/sidebar-prefs";
import {
	BookOpenLinearIcon,
	BotIcon,
	ComposeIcon,
	HostServerIcon,
	KnowledgeNavIcon,
	PanelLeftIcon,
	ProjectsIcon,
	PuzzleIcon,
} from "../icons";
import { MobileLinkNavItem, ScheduleNavItem } from "./MemoryNavItem";

type PrimaryNavKey = "newTask" | "projects" | "literature" | "bots" | "knowledge" | "skills" | "hosts";
const SKILLS_SETTINGS_CATEGORIES: ReadonlySet<string> = new Set(["skills", "mcp", "zotero", "extensions"]);
const HOST_SETTINGS_CATEGORIES: ReadonlySet<string> = new Set(["compute", "workflows"]);

export function isPrimaryNavActive(
	key: PrimaryNavKey,
	state: { view: AppView; settingsOpen: boolean; settingsCategory: SettingsCategory },
): boolean {
	if (key === "newTask") return state.view === "chat" && !state.settingsOpen;
	if (key === "projects") return state.view === "projects" && !state.settingsOpen;
	if (key === "literature") return state.view === "literature" && !state.settingsOpen;
	if (key === "bots") return state.view === "bots" && !state.settingsOpen;
	if (key === "knowledge") return state.view === "knowledge" || state.view === "memory";
	if (key === "skills")
		return (
			state.view === "skills" ||
			(state.settingsOpen && SKILLS_SETTINGS_CATEGORIES.has(state.settingsCategory))
		);
	return (
		state.view === "hosts" || (state.settingsOpen && HOST_SETTINGS_CATEGORIES.has(state.settingsCategory))
	);
}

const PRIMARY_ITEMS: ReadonlyArray<{
	key: PrimaryNavKey;
	icon: typeof ComposeIcon;
	label: PrimaryNavKey;
}> = [
	{ key: "newTask", icon: ComposeIcon, label: "newTask" },
	{ key: "projects", icon: ProjectsIcon, label: "projects" },
	{ key: "literature", icon: BookOpenLinearIcon, label: "literature" },
	{ key: "bots", icon: BotIcon, label: "bots" },
	{ key: "knowledge", icon: KnowledgeNavIcon, label: "knowledge" },
	{ key: "skills", icon: PuzzleIcon, label: "skills" },
	{ key: "hosts", icon: HostServerIcon, label: "hosts" },
];

export const WORKBENCH_NAV_ORDER: readonly PrimaryNavKey[] = Object.freeze(
	PRIMARY_ITEMS.map(({ key }) => key),
);

/** 文案键与入口键不同名的几项 */
const NAV_LABELS: Partial<Record<PrimaryNavKey, "knowledgeMemory" | "projectSpace">> = {
	knowledge: "knowledgeMemory",
	projects: "projectSpace",
};

/** 一级入口的去向：知识库与记忆合成一页「知识与记忆」，项目进「项目空间」，其余各进各自整页。 */
function selectPrimary(key: PrimaryNavKey): void {
	const ui = useUiStore.getState();
	useKnowledgeStore.getState().close();
	if (key === "newTask") {
		ui.setView("chat");
		const sessions = useSessionsStore.getState();
		sessions.createDraftSession(sessions.cwd ?? undefined);
		return;
	}
	if (key === "skills") useSettingsStore.getState().setOpen(false);
	ui.setView(key);
}

function useLeftNavResize() {
	return useHorizontalResize({
		direction: "right-edge",
		defaultWidth: DEFAULT_SIDEBAR_WIDTH,
		readInitial: readInitialSidebarWidth,
		clamp: clampSidebarWidth,
		persist: writeSidebarWidth,
		reclampOnWindowResize: true,
	});
}

function isNarrowViewport(): boolean {
	return (
		typeof window !== "undefined" &&
		window.innerWidth > 0 &&
		window.innerWidth < SIDEBAR_AUTO_COLLAPSE_BREAKPOINT
	);
}

/** 窄窗口（<940px）自动折叠为图标轨，不改写用户宽屏偏好；拉回宽屏后自动恢复用户偏好 */
function useResponsiveSidebarCollapsed() {
	const [prefCollapsed, setPrefCollapsed] = useState(() => readInitialSidebarCollapsed());
	const [isNarrow, setIsNarrow] = useState(isNarrowViewport);
	const [narrowOverrideOpen, setNarrowOverrideOpen] = useState(false);

	useEffect(() => {
		if (typeof window === "undefined") return undefined;
		const onResize = () => {
			const nextNarrow = isNarrowViewport();
			setIsNarrow((prev) => {
				if (prev !== nextNarrow) setNarrowOverrideOpen(false);
				return nextNarrow;
			});
		};
		window.addEventListener("resize", onResize);
		return () => window.removeEventListener("resize", onResize);
	}, []);

	const collapsed = isNarrow ? !narrowOverrideOpen : prefCollapsed;
	const toggleCollapsed = () => {
		if (isNarrow) {
			setNarrowOverrideOpen((v) => !v);
			return;
		}
		setPrefCollapsed((v) => {
			const next = !v;
			writeSidebarCollapsed(next);
			return next;
		});
	};
	return { collapsed, toggleCollapsed };
}

/**
 * 左侧研究工作台导航：一级入口 + 日程；项目与会话区、底部账户区由外壳注入（V2 的积木）。
 * 不显示任何数字（入口角标、主机数、项目会话数、相对时间）。
 */
export function WorkbenchNav({
	sessions,
	account,
	footerAction,
}: {
	sessions: ReactNode;
	account: ReactNode;
	footerAction?: ReactNode;
}) {
	const t = useT();
	const { collapsed, toggleCollapsed } = useResponsiveSidebarCollapsed();
	const navResize = useLeftNavResize();
	const view = useUiStore((s) => s.view);
	const settingsOpen = useSettingsStore((s) => s.open);
	const settingsCategory = useSettingsStore((s) => s.category);
	const navLabel = (label: PrimaryNavKey) => t(`workbench.nav.${NAV_LABELS[label] ?? label}`);

	return (
		<aside
			className={`workbench-nav${collapsed ? "" : " is-wide"}`}
			style={!collapsed ? { inlineSize: `${navResize.width}px` } : undefined}
			aria-label={t("workbench.nav.title")}
			data-testid="workbench-nav"
			data-collapsed={collapsed ? "true" : "false"}
		>
			<div className="workbench-nav-header">
				{!collapsed && <span className="workbench-nav-section-title">{t("workbench.nav.primaryGroup")}</span>}
				<button
					type="button"
					className="workbench-nav-collapse"
					onClick={toggleCollapsed}
					title={collapsed ? t("workbench.nav.expand") : t("workbench.nav.collapse")}
					aria-label={collapsed ? t("workbench.nav.expand") : t("workbench.nav.collapse")}
					aria-expanded={!collapsed}
					data-testid="workbench-nav-collapse"
				>
					<PanelLeftIcon size={16} />
				</button>
			</div>
			<nav className="workbench-nav-list" aria-label={t("workbench.nav.title")}>
				{PRIMARY_ITEMS.map(({ key, icon: Icon, label }) => {
					const active = isPrimaryNavActive(key, { view, settingsOpen, settingsCategory });
					return (
						<button
							key={key}
							type="button"
							className={`workbench-nav-item${active ? " is-active" : ""}`}
							onClick={() => selectPrimary(key)}
							aria-current={active ? "page" : undefined}
							title={navLabel(label)}
							aria-label={navLabel(label)}
						>
							<Icon size={17} />
							<span>{navLabel(label)}</span>
						</button>
					);
				})}
				<ScheduleNavItem />
				<MobileLinkNavItem />
			</nav>
			{!collapsed && sessions}
			<div className="workbench-nav-footer">
				{footerAction}
				{account}
			</div>
			{!collapsed && (
				/* biome-ignore lint/a11y/useSemanticElements: interactive drag resizer uses focusable div separator */
				<div
					role="separator"
					aria-orientation="vertical"
					tabIndex={0}
					aria-label={t("message.v2.panel.resizeLeftNav")}
					aria-valuemin={MIN_SIDEBAR_WIDTH}
					aria-valuemax={MAX_SIDEBAR_WIDTH}
					aria-valuenow={navResize.width}
					title={t("message.v2.panel.resizeLeftNav")}
					className={`v2-left-nav-resizer${navResize.dragging ? " is-dragging" : ""}`}
					data-testid="v2-left-nav-resizer"
					{...navResize.resizerProps}
				/>
			)}
		</aside>
	);
}
