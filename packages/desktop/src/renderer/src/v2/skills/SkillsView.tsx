import { useEffect, useMemo, useState } from "react";
import { useI18nStore, useT } from "../../i18n";
import { useBotsStore } from "../../stores/bots";
import { useCatalogStore } from "../../stores/catalog";
import { useSettingsStore } from "../../stores/settings";
import { useUiStore } from "../../stores/ui";
import { StreamBar } from "../settings/parts";
import { WorkbenchShell } from "../shell/WorkbenchShell";
import "../settings/settings.css";
import { AddFromUrlModal } from "./AddFromUrlModal";
import { AddPluginModal } from "./AddPluginModal";
import { useBriefStore, useResourceBriefs } from "./brief-store";
import type { RowEnv } from "./CapabilityRow";
import { ConfigPanelModal, type PanelTarget } from "./ConfigPanelModal";
import {
	assignContext,
	buildInstalled,
	type CapItem,
	type Category,
	type ConfigTarget,
	countByCategory,
	filterItems,
} from "./capability-items";
import { OfficialResearchPacksBar } from "./OfficialResearchPacksBar";
import { buildRecommended, type RecItem } from "./recommended";
import { CapabilityList, CategoryBar, PageHead, Toolbar, type ViewTab } from "./SkillsParts";
import { useSkillsData } from "./use-skills-data";
import "./skills.css";

/** 精选推荐里的扩展包来自 pi.dev 目录（与插件页同一 store，只看 extension）。 */
function useExtensionCatalog(active: boolean) {
	useEffect(() => {
		if (!active) return;
		const s = useCatalogStore.getState();
		if (s.catalogType !== "extension") s.setCatalogType("extension");
		else if (s.catalogPage === 0 && !s.catalogLoading) void s.searchCatalog(false);
	}, [active]);
	return useCatalogStore((s) => s.catalogPackages);
}

/** 其它页（设置里挪过来的分类、旧入口）要求打开的配置：落到分类或配置弹窗。 */
function useDrawerRequest(onCategory: (c: Category) => void, onPanel: (p: PanelTarget) => void) {
	const requested = useUiStore((s) => s.capabilityDrawer);
	useEffect(() => {
		if (!requested) return;
		if (requested === "mcp") onCategory("mcp");
		else if (requested === "skills") onCategory("skill");
		else if (requested === "extensions" || requested === "uiPlugins") onCategory("plugin");
		else if (requested === "zotero" || requested === "institutional") onPanel(requested);
		useUiStore.getState().setCapabilityDrawer(null);
	}, [requested, onCategory, onPanel]);
}

function usePageState() {
	const [tab, setTab] = useState<ViewTab>("installed");
	const [category, setCategory] = useState<Category | "all">("all");
	const [query, setQuery] = useState("");
	const [botKey, setBotKey] = useState("");
	const [modal, setModal] = useState<"url" | "plugin" | null>(null);
	const [panel, setPanel] = useState<PanelTarget | null>(null);
	return {
		tab,
		setTab,
		category,
		setCategory,
		query,
		setQuery,
		botKey,
		setBotKey,
		modal,
		setModal,
		panel,
		setPanel,
	};
}

/**
 * V2「技能与连接」（负责人原型 SkillsAndConnectionsView）：单栏编排——标题与两个添加入口、已安装 / 精选推荐、
 * 搜索与 bot 筛选、细线分类条；每行右侧点亮昆虫即把这条能力分配给对应 bot（写回 bot 定义）。
 */
export function SkillsView() {
	const t = useT();
	const language = useI18nStore((s) => s.language);
	const rows = useBotsStore((s) => s.rows);
	const configured = useCatalogStore((s) => s.configuredPackages);
	const data = useSkillsData();
	const page = usePageState();
	const catalog = useExtensionCatalog(page.tab === "recommended");
	useDrawerRequest(page.setCategory, page.setPanel);
	const { sources } = data;
	const built = useMemo(() => buildInstalled(sources, t), [sources, t]);
	const installed = useResourceBriefs(built, !data.loading);
	const briefProgress = useBriefStore((s) => s.progress);
	const ctx = useMemo(() => assignContext(sources), [sources]);
	const recommended = useMemo(
		() => buildRecommended(sources.mcpConfig, catalog, configured, language),
		[sources.mcpConfig, catalog, configured, language],
	);
	const pool: readonly (CapItem | RecItem)[] = page.tab === "installed" ? installed : recommended;
	const filter = {
		category: page.category,
		query: page.query,
		botKey: page.tab === "installed" ? page.botKey : "",
	};
	const visible = filterItems(pool, filter, rows, ctx);
	const onConfig = (target: ConfigTarget) =>
		target === "knowledge" ? useSettingsStore.getState().openWith("knowledge") : page.setPanel(target);
	const env: RowEnv = { rows, ctx, cwd: data.cwd, onChanged: () => void data.refresh(), onConfig };
	const done = (category: Category) => {
		page.setModal(null);
		page.setTab("installed");
		page.setCategory(category);
		void data.refresh();
	};
	return (
		<WorkbenchShell>
			<div className="v2-cap-view" data-testid="v2-skills">
				<div className="v2-cap-col">
					<PageHead onUrl={() => page.setModal("url")} onPlugin={() => page.setModal("plugin")} />
					<Toolbar
						tab={page.tab}
						onTab={page.setTab}
						counts={{ installed: installed.length, recommended: recommended.filter((r) => !r.added).length }}
						query={page.query}
						onQuery={page.setQuery}
						botKey={page.botKey}
						onBot={page.setBotKey}
						rows={rows}
					/>
					<CategoryBar value={page.category} counts={countByCategory(pool)} onChange={page.setCategory} />
					<StreamBar active={data.loading || briefProgress !== null} />
					{briefProgress && (
						<p className="v2-cap-brief-progress">{t("skillsConnections.v2.brief.progress", briefProgress)}</p>
					)}
					{data.error && <p className="v2-cap-error">{data.error}</p>}
					{page.tab === "installed" && (page.category === "all" || page.category === "skill") && (
						<OfficialResearchPacksBar onInstalled={() => void data.refresh()} />
					)}
					<CapabilityList items={visible} grouped={page.category === "all"} env={env} />
				</div>
				{page.modal === "url" && (
					<AddFromUrlModal
						onClose={() => page.setModal(null)}
						onDone={(kind) => done(kind === "mcp" ? "mcp" : "skill")}
					/>
				)}
				{page.modal === "plugin" && (
					<AddPluginModal onClose={() => page.setModal(null)} onDone={() => done("plugin")} />
				)}
				{page.panel && <ConfigPanelModal target={page.panel} onClose={() => page.setPanel(null)} />}
			</div>
		</WorkbenchShell>
	);
}
