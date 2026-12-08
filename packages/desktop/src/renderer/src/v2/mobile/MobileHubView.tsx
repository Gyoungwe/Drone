import { useT } from "../../i18n";
import { BotSettingsView } from "../bots/BotSettingsView";
import { HostsView } from "../hosts/HostsView";
import { InlineBanner, UnderlineTabs } from "../primitives";
import { ProjectsView } from "../projects/ProjectsView";
import { SchedulePage } from "../schedule/SchedulePage";
import { useMobileLinkPrefs } from "../settings/mobile-link-prefs";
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

/** 底部第 4 栏「项目·Bot」聚合页：顶部下划线页签切换，复用现有桌面组件不分裂代码。 */
export function MobileHubView() {
	const t = useT();
	const section = useMobileNavStore((s) => s.hubSection);
	const setSection = useMobileNavStore((s) => s.setHubSection);
	const readonly = useMobileLinkPrefs((s) => s.accessMode === "readonly");

	return (
		<section className="v2-m-hub" data-testid="v2-mobile-hub" data-readonly={readonly ? "true" : undefined}>
			<UnderlineTabs
				className="v2-m-hub-bar"
				ariaLabel={t("mobileV2.hub.tabsLabel")}
				value={section}
				tabs={SECTIONS.map((item) => ({
					id: item.id,
					label: t(item.labelKey),
				}))}
				onChange={setSection}
			/>
			{readonly && (
				<div className="v2-m-hub-readonly">
					<InlineBanner tone="warn" testId="v2-mobile-hub-readonly">
						{t("mobileV2.inbox.readonlyNotice")}
					</InlineBanner>
				</div>
			)}
			<div
				id="v2-mobile-hub-panel"
				role="tabpanel"
				className="v2-m-hub-body"
				data-readonly={readonly ? "true" : undefined}
			>
				{section === "projects" && <ProjectsView />}
				{section === "bots" && <BotSettingsView />}
				{section === "schedule" && <SchedulePage />}
				{section === "hosts" && <HostsView />}
			</div>
		</section>
	);
}
