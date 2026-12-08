import type { ReactNode } from "react";
import {
	BookOpenLinearIcon,
	BotIcon,
	CalendarIcon,
	HostServerIcon,
	InboxIcon,
	KnowledgeNavIcon,
	PhoneIcon,
	ProjectsIcon,
	PuzzleIcon,
} from "../../components/icons";
import { useT } from "../../i18n";
import { useItemsStore } from "../../stores/items";
import { useKnowledgeStore } from "../../stores/knowledge";
import { type AppView, useUiStore } from "../../stores/ui";
import { CountBadge, StatusChip } from "../primitives";
import { useMobileLinkPrefs } from "../settings/mobile-link-prefs";
import { type MobileTab, useMobileNavStore } from "./use-mobile-layout";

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
	tab: MobileTab | null,
	view: AppView,
	needsYouCount: number,
): DrawerEntry[] {
	return [
		{
			id: "inbox",
			label: t("mobileV2.nav.inbox"),
			active: tab === "inbox",
			badge: needsYouCount,
			icon: <InboxIcon size={16} />,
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
			icon: <PhoneIcon size={16} />,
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
	const readonly = useMobileLinkPrefs((s) => s.accessMode === "readonly");
	const entries = buildDrawerEntries(t, tab, view, needsYouCount);

	return (
		<nav
			className="v2-m-drawer-nav"
			aria-label={t("mobileV2.drawer.entriesGroup")}
			data-readonly={readonly ? "true" : undefined}
		>
			<div className="v2-m-drawer-sec-title">
				<span>{t("mobileV2.drawer.entriesGroup")}</span>
				{readonly && <StatusChip tone="warn">{t("mobileV2.topBar.modeReadonly")}</StatusChip>}
			</div>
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
						<CountBadge tone="warn" count={entry.badge > 99 ? "99+" : entry.badge} />
					) : null}
				</button>
			))}
		</nav>
	);
}
