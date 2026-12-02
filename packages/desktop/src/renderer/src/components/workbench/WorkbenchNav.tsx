import { type ReactNode, useEffect, useRef, useState } from "react";
import { useT } from "../../i18n";
import { usePluginEntries } from "../../plugins/PluginRegions";
import { UI_REGIONS } from "../../plugins/slots";
import { selectHosts, useComputeStore } from "../../stores/compute";
import { useKnowledgeStore } from "../../stores/knowledge";
import { useSessionsStore } from "../../stores/sessions";
import { type SettingsCategory, useSettingsStore } from "../../stores/settings";
import { type AppView, useUiStore } from "../../stores/ui";
import { useBotAttentionCount } from "../bots/use-bot-attention";
import {
	BotIcon,
	ComposeIcon,
	GearIcon,
	HelpIcon,
	HostServerIcon,
	InfoIcon,
	KnowledgeNavIcon,
	PanelLeftIcon,
	PuzzleIcon,
} from "../icons";
import { BotModeNavItems } from "./MemoryNavItem";
import { SidebarSessions } from "./SidebarSessions";

type PrimaryNavKey = "newTask" | "bots" | "knowledge" | "skills" | "hosts";
const SKILLS_SETTINGS_CATEGORIES: readonly string[] = ["skills", "mcp", "zotero", "extensions"];
const HOST_SETTINGS_CATEGORIES: readonly string[] = ["compute", "workflows"];

export function isPrimaryNavActive(
	key: PrimaryNavKey,
	state: { view: AppView; settingsOpen: boolean; settingsCategory: SettingsCategory },
): boolean {
	if (key === "newTask") return state.view === "chat" && !state.settingsOpen;
	if (key === "bots") return state.view === "bots" && !state.settingsOpen;
	if (key === "knowledge") return state.view === "knowledge";
	if (key === "skills")
		return (
			state.view === "skills" ||
			(state.settingsOpen && SKILLS_SETTINGS_CATEGORIES.includes(state.settingsCategory))
		);
	return (
		state.view === "hosts" ||
		(state.settingsOpen && HOST_SETTINGS_CATEGORIES.includes(state.settingsCategory))
	);
}

const PRIMARY_ITEMS: ReadonlyArray<{
	key: PrimaryNavKey;
	icon: typeof ComposeIcon;
	label: PrimaryNavKey;
}> = [
	{ key: "newTask", icon: ComposeIcon, label: "newTask" },
	{ key: "bots", icon: BotIcon, label: "bots" },
	{ key: "knowledge", icon: KnowledgeNavIcon, label: "knowledge" },
	{ key: "skills", icon: PuzzleIcon, label: "skills" },
	{ key: "hosts", icon: HostServerIcon, label: "hosts" },
];

export const WORKBENCH_NAV_ORDER: readonly PrimaryNavKey[] = Object.freeze(
	PRIMARY_ITEMS.map(({ key }) => key),
);

const COLLAPSE_KEY = "drone.sidebar.collapsed";

/**
 * 左侧研究工作台导航：一级入口保持稳定，项目和最近会话沿用真实会话数据。
 * 旧的设置和帮助入口收进头像菜单，但仍使用现有 SettingsStore 兼容跳转。
 * counts=false（V2）：不显示任何数字（入口角标、主机数、项目会话数、相对时间）。
 * sessions：项目与会话区插槽（V2 注入自己的积木；旧界面不传）。
 * mergeMemory（V2）：知识库与记忆合成一个入口「知识与记忆」，进整页视图而不是知识库弹层；不再单列「记忆」。
 */
export function WorkbenchNav({
	counts = true,
	sessions,
	account,
	mergeMemory = false,
}: {
	counts?: boolean;
	mergeMemory?: boolean;
	/** 项目与会话区：外壳可替换（V2 传自己的积木）；不传用旧界面的 SidebarSessions */
	sessions?: ReactNode;
	/** 底部账户区：外壳可替换（V2 传自己的积木）；不传用旧界面的设置 / 帮助 / 关于菜单；传 null = 不要账户区 */
	account?: ReactNode;
}) {
	const t = useT();
	const [accountOpen, setAccountOpen] = useState(false);
	const accountRef = useRef<HTMLDivElement>(null);
	const [collapsed, setCollapsed] = useState(() => {
		try {
			return localStorage.getItem(COLLAPSE_KEY) === "1";
		} catch {
			return false;
		}
	});
	const toggleCollapsed = () =>
		setCollapsed((v) => {
			try {
				localStorage.setItem(COLLAPSE_KEY, v ? "0" : "1");
			} catch {
				// 存储不可用：只在本次会话生效
			}
			return !v;
		});
	const view = useUiStore((s) => s.view);
	const setView = useUiStore((s) => s.setView);
	const cwd = useSessionsStore((s) => s.cwd);
	const activeSessionId = useSessionsStore((s) => s.activeSessionId);
	const createDraftSession = useSessionsStore((s) => s.createDraftSession);
	const closeKnowledge = useKnowledgeStore((s) => s.close);
	const openKnowledge = useKnowledgeStore((s) => s.open);
	const settingsOpen = useSettingsStore((s) => s.open);
	const settingsCategory = useSettingsStore((s) => s.category);
	const hostCount = useComputeStore(selectHosts).length;
	const skillAttentionCount = useSettingsStore((s) => s.skillDiagnostics.length);
	const botCount = useBotAttentionCount();
	const badges = counts
		? { newTask: 0, bots: botCount, knowledge: 0, skills: skillAttentionCount, hosts: 0 }
		: { newTask: 0, bots: 0, knowledge: 0, skills: 0, hosts: 0 };
	// 插件贡献的全屏视图（rail.view 区域，挂钩 4）
	const pluginViews = usePluginEntries(UI_REGIONS.RailView);

	// 角标数字进可读名：「Bot，有 2 件事等你定」
	const navLabel = (label: PrimaryNavKey) =>
		t(`workbench.nav.${mergeMemory && label === "knowledge" ? "knowledgeMemory" : label}`);
	const navName = (label: PrimaryNavKey) =>
		counts && label === "bots" && botCount > 0
			? t("bots.nav.labelWithCount", { count: botCount })
			: navLabel(label);
	const selectPrimary = (key: PrimaryNavKey) => {
		if (key === "newTask") {
			closeKnowledge();
			setView("chat");
			createDraftSession(cwd ?? undefined);
			return;
		}
		if (key === "knowledge" && mergeMemory) {
			closeKnowledge();
			return setView("knowledge");
		}
		if (key === "knowledge") {
			useUiStore.getState().setKnowledgeTab("home");
			openKnowledge({ cwd, sessionId: activeSessionId, tab: "reviews" });
			return;
		}
		closeKnowledge();
		if (key === "bots") return setView("bots");
		if (key === "skills") {
			useSettingsStore.getState().setOpen(false);
			setView("skills");
			return;
		}
		useUiStore.getState().setView("hosts");
	};
	useEffect(() => {
		if (!accountOpen) return;
		const onPointerDown = (event: PointerEvent) => {
			if (!accountRef.current?.contains(event.target as Node)) setAccountOpen(false);
		};
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.key === "Escape") setAccountOpen(false);
		};
		window.addEventListener("pointerdown", onPointerDown);
		window.addEventListener("keydown", onKeyDown);
		return () => {
			window.removeEventListener("pointerdown", onPointerDown);
			window.removeEventListener("keydown", onKeyDown);
		};
	}, [accountOpen]);

	return (
		<aside
			className={`workbench-nav${collapsed ? "" : " is-wide"}`}
			aria-label={t("workbench.nav.title")}
			data-testid="workbench-nav"
		>
			<button
				type="button"
				className="workbench-nav-collapse"
				onClick={toggleCollapsed}
				title={collapsed ? t("workbench.nav.expand") : t("workbench.nav.collapse")}
				aria-label={collapsed ? t("workbench.nav.expand") : t("workbench.nav.collapse")}
				aria-expanded={!collapsed}
			>
				<PanelLeftIcon size={16} />
			</button>
			<nav className="workbench-nav-list" aria-label={t("workbench.nav.title")}>
				{PRIMARY_ITEMS.map(({ key, icon: Icon, label }) => {
					const active =
						isPrimaryNavActive(key, { view, settingsOpen, settingsCategory }) ||
						(mergeMemory && key === "knowledge" && view === "memory");
					return (
						<button
							key={key}
							type="button"
							className={`workbench-nav-item${active ? " is-active" : ""}`}
							onClick={() => selectPrimary(key)}
							aria-current={active ? "page" : undefined}
							title={navName(label)}
							aria-label={navName(label)}
						>
							<Icon size={17} />
							<span>{navLabel(label)}</span>
							{badges[key] > 0 && (
								<span className="workbench-nav-badge" aria-hidden="true">
									{badges[key]}
								</span>
							)}
							{counts && key === "hosts" && hostCount > 0 && (
								<span className="workbench-nav-count" aria-hidden="true">
									{hostCount}
								</span>
							)}
						</button>
					);
				})}
				<BotModeNavItems memory={!mergeMemory} />
				{pluginViews.map((entry) => (
					<button
						key={entry.id}
						type="button"
						className={`workbench-nav-item${view === entry.id ? " is-active" : ""}`}
						onClick={() => {
							closeKnowledge();
							setView(entry.id as AppView);
						}}
						aria-current={view === entry.id ? "page" : undefined}
						title={entry.title}
						data-plugin={entry.pluginName}
					>
						<PuzzleIcon size={17} />
						<span>{entry.title}</span>
					</button>
				))}
			</nav>
			{!collapsed && (sessions ?? <SidebarSessions />)}
			{account !== undefined ? (
				account
			) : (
				<div className="workbench-nav-account" ref={accountRef}>
					<button
						type="button"
						className={`workbench-nav-account-button${accountOpen ? " is-open" : ""}`}
						onClick={() => setAccountOpen((open) => !open)}
						aria-label={t("workbench.nav.account")}
						aria-haspopup="menu"
						aria-expanded={accountOpen}
						title={t("workbench.nav.account")}
					>
						<span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md border border-border bg-surface text-ink-2">
							<GearIcon size={14} />
						</span>
						<span>{t("workbench.nav.account")}</span>
					</button>
					{accountOpen && (
						<div className="workbench-nav-account-menu" role="menu">
							<button
								type="button"
								role="menuitem"
								onClick={() => {
									setAccountOpen(false);
									useSettingsStore.getState().openWith("general");
								}}
							>
								<GearIcon size={15} />
								{t("workbench.nav.settings")}
							</button>
							<button
								type="button"
								role="menuitem"
								onClick={() => {
									setAccountOpen(false);
									useSettingsStore.getState().openWith("about");
								}}
							>
								<HelpIcon size={15} />
								{t("workbench.nav.help")}
							</button>
							<button
								type="button"
								role="menuitem"
								onClick={() => {
									setAccountOpen(false);
									useSettingsStore.getState().openWith("about");
								}}
							>
								<InfoIcon size={15} />
								{t("settings.category.about")}
							</button>
						</div>
					)}
				</div>
			)}
		</aside>
	);
}
