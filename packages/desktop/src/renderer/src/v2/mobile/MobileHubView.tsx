import { useT } from "../../i18n";
import { BotSettingsView } from "../bots/BotSettingsView";
import { HostsView } from "../hosts/HostsView";
import { ProjectsView } from "../projects/ProjectsView";
import { SchedulePage } from "../schedule/SchedulePage";
import { type MobileHubSection, useMobileNavStore } from "./use-mobile-layout";

const SECTIONS: readonly {
	id: MobileHubSection;
	labelKey: "mobileV2.hub.projects" | "mobileV2.hub.bots" | "mobileV2.hub.schedule" | "mobileV2.hub.hosts";
}[] = [
	{ id: "projects", labelKey: "mobileV2.hub.projects" },
	{ id: "bots", labelKey: "mobileV2.hub.bots" },
	{ id: "schedule", labelKey: "mobileV2.hub.schedule" },
	{ id: "hosts", labelKey: "mobileV2.hub.hosts" },
];

/** 底部第 4 栏「项目·Bot」聚合页：顶部四段胶囊切换，复用现有桌面组件不分裂代码。 */
export function MobileHubView() {
	const t = useT();
	const section = useMobileNavStore((s) => s.hubSection);
	const setSection = useMobileNavStore((s) => s.setHubSection);

	return (
		<section className="v2-m-hub" data-testid="v2-mobile-hub">
			<div className="v2-m-hub-bar" role="tablist" aria-label={t("mobileV2.hub.tabsLabel")}>
				{SECTIONS.map((item) => {
					const active = section === item.id;
					return (
						<button
							key={item.id}
							id={`v2-mobile-hub-tab-${item.id}`}
							type="button"
							role="tab"
							aria-selected={active}
							aria-controls="v2-mobile-hub-panel"
							className={`v2-m-hub-pill${active ? " is-active" : ""}`}
							data-testid={`v2-mobile-hub-${item.id}`}
							onClick={() => setSection(item.id)}
						>
							{t(item.labelKey)}
						</button>
					);
				})}
			</div>
			<div
				id="v2-mobile-hub-panel"
				role="tabpanel"
				aria-labelledby={`v2-mobile-hub-tab-${section}`}
				className="v2-m-hub-body"
			>
				{section === "projects" && <ProjectsView />}
				{section === "bots" && <BotSettingsView />}
				{section === "schedule" && <SchedulePage />}
				{section === "hosts" && <HostsView />}
			</div>
		</section>
	);
}
