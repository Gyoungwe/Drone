import { useCallback, useEffect, useMemo, useState } from "react";
import { getPi } from "../../api";
import { useI18nStore, useT } from "../../i18n";
import { useBotsStore } from "../../stores/bots";
import { useCatalogStore } from "../../stores/catalog";
import { COMPOSER_FOCUS_EVENT, NEW_SESSION_DRAFT_KEY, useDraftStore } from "../../stores/drafts";
import { useSessionsStore } from "../../stores/sessions";
import { useUiStore } from "../../stores/ui";
import { V2Button } from "../primitives";
import { StreamBar } from "../settings/parts";
import { WorkbenchShell } from "../shell/WorkbenchShell";
import "../settings/settings.css";
import { AddFromUrlModal } from "./AddFromUrlModal";
import { AddPluginModal } from "./AddPluginModal";
import { useBriefStore, useResourceBriefs } from "./brief-store";
import { useBuiltinSkillRepoItems } from "./builtin-skill-repos";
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
import { buildRecommended, type RecItem } from "./recommended";
import { SkillPreviewPane } from "./SkillPreviewPane";
import {
	CapabilityList,
	CategoryBar,
	PageHead,
	RecommendedNotice,
	Toolbar,
	type ViewTab,
} from "./SkillsParts";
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
		else if (requested === "zotero" || requested === "institutional" || requested === "knowledge")
			onPanel(requested);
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
	const [selectedId, setSelectedId] = useState<string | null>(null);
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
		selectedId,
		setSelectedId,
	};
}

function useSkillsModel(page: ReturnType<typeof usePageState>) {
	const t = useT();
	const language = useI18nStore((s) => s.language);
	const rows = useBotsStore((s) => s.rows);
	const configured = useCatalogStore((s) => s.configuredPackages);
	const data = useSkillsData();
	const catalog = useExtensionCatalog(page.tab === "recommended");
	useDrawerRequest(page.setCategory, page.setPanel);
	const { sources } = data;
	const builtinRepos = useBuiltinSkillRepoItems(language, data.refresh);
	const built = useMemo(() => buildInstalled(sources, t, language), [sources, t, language]);
	const briefedInstalled = useResourceBriefs(built, !data.loading);
	const installed = useMemo(
		() => [...briefedInstalled, ...builtinRepos.items],
		[briefedInstalled, builtinRepos.items],
	);
	const briefProgress = useBriefStore((s) => s.progress);
	const ctx = useMemo(() => assignContext(sources), [sources]);
	const recommended = useMemo(
		() => buildRecommended(sources.mcpConfig, catalog, configured, language),
		[sources.mcpConfig, catalog, configured, language],
	);
	const pool: readonly (CapItem | RecItem)[] = page.tab === "installed" ? installed : recommended;
	const visible = filterItems(
		pool,
		{ category: page.category, query: page.query, botKey: page.tab === "installed" ? page.botKey : "" },
		rows,
		ctx,
	);
	const selectedItem =
		page.tab === "installed" && page.selectedId
			? (installed.find((item) => item.id === page.selectedId) ?? null)
			: null;
	return {
		rows,
		data,
		installed,
		recommended,
		pool,
		visible,
		briefProgress,
		ctx,
		selectedItem,
		packError: builtinRepos.error,
	};
}

function launchStudioCreateWithAi(prompt: string): void {
	const key = useSessionsStore.getState().activeSessionId ?? NEW_SESSION_DRAFT_KEY;
	useDraftStore.getState().updateDraft(key, (draft) => ({
		...draft,
		text: prompt,
		slashCommand: null,
		subagent: null,
	}));
	useUiStore.getState().setView("chat");
	window.dispatchEvent(new Event(COMPOSER_FOCUS_EVENT));
}

function PreviewSideHeader({ item, onClose }: { item: CapItem; onClose: () => void }) {
	const t = useT();
	const repoUrl = item.repoUrl;
	return (
		<div className="v2-cap-side-head">
			<button
				type="button"
				className="v2-cap-side-back"
				onClick={onClose}
				data-testid="v2-skill-preview-close"
			>
				← {t("skillsConnections.v2.preview.close")}
			</button>
			<span className="v2-cap-side-name" title={item.name}>
				{item.name}
			</span>
			{repoUrl && (
				<V2Button
					size="sm"
					className="v2-cap-side-repo"
					title={t("skillsConnections.v2.jumpRepo", { url: repoUrl })}
					onClick={() => void getPi().openResourceExternal(repoUrl)}
					data-testid="v2-skill-preview-repo"
				>
					{t("skillsConnections.v2.preview.repoBtn")}
				</V2Button>
			)}
		</div>
	);
}

function SkillsModals({
	page,
	onDone,
	onRefresh,
}: {
	page: ReturnType<typeof usePageState>;
	onDone: (category: Category) => void;
	onRefresh: () => void;
}) {
	return (
		<>
			{page.modal === "url" && (
				<AddFromUrlModal
					onClose={() => page.setModal(null)}
					onDone={(kind) => onDone(kind === "mcp" ? "mcp" : "skill")}
				/>
			)}
			{page.modal === "plugin" && (
				<AddPluginModal onClose={() => page.setModal(null)} onDone={() => onDone("plugin")} />
			)}
			{page.panel && (
				<ConfigPanelModal target={page.panel} onClose={() => page.setPanel(null)} onChanged={onRefresh} />
			)}
		</>
	);
}

/**
 * V2「技能与连接」（负责人原型 SkillsAndConnectionsView）：单栏编排 + 默认收起的右侧详情预览栏。
 */
export function SkillsView() {
	const t = useT();
	const page = usePageState();
	const { rows, data, installed, recommended, pool, visible, briefProgress, ctx, selectedItem, packError } =
		useSkillsModel(page);
	const onConfig = (target: ConfigTarget) => page.setPanel(target);
	const handleChanged = useCallback(() => {
		void useCatalogStore.getState().refreshConfiguredPackages();
		void data.refresh();
	}, [data.refresh]);
	const handleTabChange = useCallback(
		(nextTab: ViewTab) => {
			page.setTab(nextTab);
			if (nextTab === "installed") void data.refresh();
		},
		[page.setTab, data.refresh],
	);
	const env: RowEnv = {
		rows,
		ctx,
		cwd: data.cwd,
		onChanged: handleChanged,
		onConfig,
		selectedId: selectedItem?.id ?? null,
		onSelect: (item) => page.setSelectedId((prev) => (prev === item.id ? null : item.id)),
	};
	const done = (category: Category) => {
		page.setModal(null);
		page.setTab("installed");
		page.setCategory(category);
		void data.refresh();
	};
	return (
		<WorkbenchShell
			side={selectedItem ? <SkillPreviewPane item={selectedItem} env={env} /> : undefined}
			sideHeader={
				selectedItem ? (
					<PreviewSideHeader item={selectedItem} onClose={() => page.setSelectedId(null)} />
				) : undefined
			}
			sideLabel={t("skillsConnections.v2.preview.label")}
			sideOpen={Boolean(selectedItem)}
			onSideOpenChange={(open) => {
				if (!open) page.setSelectedId(null);
			}}
		>
			<div className="v2-cap-view" data-testid="v2-skills">
				<div className="v2-cap-col">
					<PageHead
						cwd={data.cwd}
						mcpConfigPath={data.sources.mcpConfig?.path}
						skillPaths={(data.sources.skills ?? []).map((s) => s.path)}
						onUrl={() => page.setModal("url")}
						onCreateWithAi={() => launchStudioCreateWithAi(t("skillsConnections.v2.createWithAiPrompt"))}
						onPlugin={() => page.setModal("plugin")}
					/>
					<Toolbar
						tab={page.tab}
						onTab={handleTabChange}
						counts={{ installed: installed.length, recommended: recommended.filter((r) => !r.added).length }}
						query={page.query}
						onQuery={page.setQuery}
						botKey={page.botKey}
						onBot={page.setBotKey}
						rows={rows}
						cwd={data.cwd}
					/>
					<CategoryBar value={page.category} counts={countByCategory(pool)} onChange={page.setCategory} />
					<StreamBar active={data.loading || briefProgress !== null} />
					{briefProgress && (
						<p className="v2-cap-brief-progress">{t("skillsConnections.v2.brief.progress", briefProgress)}</p>
					)}
					{data.error && <p className="v2-cap-error">{data.error}</p>}
					{packError && <p className="v2-cap-error">{packError}</p>}
					{page.tab === "recommended" && <RecommendedNotice />}
					<CapabilityList items={visible} grouped={page.category === "all"} env={env} query={page.query} />
				</div>
				<SkillsModals page={page} onDone={done} onRefresh={handleChanged} />
			</div>
		</WorkbenchShell>
	);
}
