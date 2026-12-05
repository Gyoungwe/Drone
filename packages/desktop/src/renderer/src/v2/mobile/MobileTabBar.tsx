import type { ReactNode } from "react";
import { useT } from "../../i18n";
import { useItemsStore } from "../../stores/items";
import { type MobileTab, useMobileNavStore } from "./use-mobile-layout";

function navIcon(children: ReactNode) {
	return (
		<svg
			width="18"
			height="18"
			viewBox="0 0 24 24"
			fill="none"
			stroke="currentColor"
			strokeWidth="1.75"
			strokeLinecap="round"
			strokeLinejoin="round"
			aria-hidden="true"
		>
			{children}
		</svg>
	);
}

const TAB_ITEMS: readonly {
	id: MobileTab;
	labelKey: "mobileV2.nav.inbox" | "mobileV2.nav.chat" | "mobileV2.nav.knowledge" | "mobileV2.nav.hub";
	icon: () => ReactNode;
}[] = [
	{
		id: "inbox",
		labelKey: "mobileV2.nav.inbox",
		icon: () =>
			navIcon(
				<>
					<polyline points="22 12 16 12 14 15 10 15 8 12 2 12" />
					<path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z" />
				</>,
			),
	},
	{
		id: "chat",
		labelKey: "mobileV2.nav.chat",
		icon: () => navIcon(<path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />),
	},
	{
		id: "knowledge",
		labelKey: "mobileV2.nav.knowledge",
		icon: () =>
			navIcon(
				<>
					<path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20" />
					<path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z" />
				</>,
			),
	},
	{
		id: "hub",
		labelKey: "mobileV2.nav.hub",
		icon: () =>
			navIcon(
				<>
					<rect x="3" y="3" width="7" height="7" rx="1.5" />
					<rect x="14" y="3" width="7" height="7" rx="1.5" />
					<rect x="3" y="14" width="7" height="7" rx="1.5" />
					<rect x="14" y="14" width="7" height="7" rx="1.5" />
				</>,
			),
	},
];

/** 手机端底部固定四栏导航：等你定（含角标）· 对话 · 产物·知识 · 项目·Bot */
export function MobileTabBar() {
	const t = useT();
	const activeTab = useMobileNavStore((s) => s.tab);
	const setTab = useMobileNavStore((s) => s.setTab);
	const needsYouCount = useItemsStore((s) => s.needsYouCount);

	return (
		<nav className="v2-m-tabbar" aria-label={t("mobileV2.nav.label")} data-testid="v2-mobile-tabbar">
			{TAB_ITEMS.map((item) => {
				const active = activeTab === item.id;
				const badge = item.id === "inbox" && needsYouCount > 0 ? needsYouCount : 0;
				return (
					<button
						key={item.id}
						type="button"
						className={`v2-m-tab${active ? " is-active" : ""}`}
						aria-current={active ? "page" : undefined}
						data-testid={`v2-mobile-tab-${item.id}`}
						onClick={() => setTab(item.id)}
					>
						<span className="v2-m-tab-icon">
							{item.icon()}
							{badge > 0 && (
								<span className="v2-m-tab-badge" data-testid="v2-mobile-inbox-badge">
									{badge > 99 ? "99+" : badge}
								</span>
							)}
						</span>
						<span className="v2-m-tab-label">{t(item.labelKey)}</span>
					</button>
				);
			})}
		</nav>
	);
}
