import type { ReactNode } from "react";
import {
	BookOpenLinearIcon,
	BotIcon,
	CalendarIcon,
	HostServerIcon,
	KnowledgeNavIcon,
	ProjectsIcon,
	PuzzleIcon,
} from "../../components/icons";
import { useT } from "../../i18n";
import { useItemsStore } from "../../stores/items";
import { useKnowledgeStore } from "../../stores/knowledge";
import { type AppView, useUiStore } from "../../stores/ui";
import { type MobileTab, useMobileNavStore } from "./use-mobile-layout";

function PhoneGlyph() {
	return (
		<svg
			width="16"
			height="16"
			viewBox="0 0 24 24"
			fill="none"
			stroke="currentColor"
			strokeWidth="1.75"
			strokeLinecap="round"
			strokeLinejoin="round"
			aria-hidden="true"
		>
			<rect x="6" y="2.5" width="12" height="19" rx="2.5" />
			<line x1="12" y1="18" x2="12.01" y2="18" />
		</svg>
	);
}

function InboxGlyph() {
	return (
		<svg
			width="16"
			height="16"
			viewBox="0 0 24 24"
			fill="none"
			stroke="currentColor"
			strokeWidth="1.75"
			strokeLinecap="round"
			strokeLinejoin="round"
			aria-hidden="true"
		>
			<polyline points="22 12 16 12 14 15 10 15 8 12 2 12" />
			<path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z" />
		</svg>
	);
}

interface DrawerEntry {
	id: string;
	label: string;
	active: boolean;
	badge?: number;
	icon: ReactNode;
	target: AppView | "inbox";
}

function buildDrawerEntries(
	t: ReturnType<typeof useT>,
	tab: MobileTab,
	view: AppView,
	needsYouCount: number,
): DrawerEntry[] {
	return [
		{
			id: "inbox",
			label: t("mobileV2.nav.inbox"),
			active: tab === "inbox",
			badge: needsYouCount,
			icon: <InboxGlyph />,
			target: "inbox",
		},
		{
			id: "projects",
			label: t("workbench.nav.projectSpace"),
			active: tab === "hub" && view === "projects",
			icon: <ProjectsIcon size={16} />,
			target: "projects",
		},
		{
			id: "literature",
			label: t("workbench.nav.literature"),
			active: tab !== "inbox" && view === "literature",
			icon: <BookOpenLinearIcon size={16} />,
			target: "literature",
		},
		{
			id: "bots",
			label: t("workbench.nav.bots"),
			active: tab === "hub" && view === "bots",
			icon: <BotIcon size={16} />,
			target: "bots",
		},
		{
			id: "knowledge",
			label: t("workbench.nav.knowledgeMemory"),
			active: tab === "knowledge",
			icon: <KnowledgeNavIcon size={16} />,
			target: "knowledge",
		},
		{
			id: "skills",
			label: t("workbench.nav.skills"),
			active: tab !== "inbox" && view === "skills",
			icon: <PuzzleIcon size={16} />,
			target: "skills",
		},
		{
			id: "hosts",
			label: t("workbench.nav.hosts"),
			active: tab === "hub" && view === "hosts",
			icon: <HostServerIcon size={16} />,
			target: "hosts",
		},
		{
			id: "schedule",
			label: t("schedule.nav"),
			active: tab === "hub" && view === "schedule",
			icon: <CalendarIcon size={16} />,
			target: "schedule",
		},
		{
			id: "mobile",
			label: t("mobileV2.settings.title"),
			active: tab !== "inbox" && view === "mobile",
			icon: <PhoneGlyph />,
			target: "mobile",
		},
	];
}

function navigateDrawerTarget(target: AppView | "inbox"): void {
	useKnowledgeStore.getState().close();
	const nav = useMobileNavStore.getState();
	if (target === "inbox") nav.setTab("inbox");
	else if (target === "projects" || target === "bots" || target === "schedule" || target === "hosts") {
		nav.setHubSection(target);
	} else if (target === "knowledge") nav.setTab("knowledge");
	else {
		useUiStore.getState().setView(target);
		nav.syncFromUiView(target);
		nav.setDrawerOpen(false);
	}
}

/** 手机端左抽屉的工作台入口菜单区：等你定（含角标）+ 全量一级视图入口。 */
export function DrawerNavEntries({ onClose }: { onClose: () => void }) {
	const t = useT();
	const view = useUiStore((s) => s.view);
	const tab = useMobileNavStore((s) => s.tab);
	const needsYouCount = useItemsStore((s) => s.needsYouCount);
	const entries = buildDrawerEntries(t, tab, view, needsYouCount);

	return (
		<nav className="v2-m-drawer-nav" aria-label={t("mobileV2.drawer.entriesGroup")}>
			<div className="v2-m-drawer-sec-title">{t("mobileV2.drawer.entriesGroup")}</div>
			{entries.map((entry) => (
				<button
					key={entry.id}
					type="button"
					className={`v2-m-drawer-nav-item${entry.active ? " is-active" : ""}`}
					data-testid={`v2-m-drawer-nav-${entry.id}`}
					aria-current={entry.active ? "page" : undefined}
					onClick={() => {
						navigateDrawerTarget(entry.target);
						onClose();
					}}
				>
					<span className="v2-m-drawer-nav-icon">{entry.icon}</span>
					<span className="v2-m-drawer-nav-label">{entry.label}</span>
					{entry.badge && entry.badge > 0 ? (
						<span className="v2-m-drawer-badge">{entry.badge > 99 ? "99+" : entry.badge}</span>
					) : null}
				</button>
			))}
		</nav>
	);
}
