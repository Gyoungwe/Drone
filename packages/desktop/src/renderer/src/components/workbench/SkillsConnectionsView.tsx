import type {
	InstitutionalStatus,
	KnowledgeCloudStatus,
	McpServerRuntimeStatus,
	McpStatus,
	SkillRepositoryRecord,
	ZoteroLocalWriteStatus,
	ZoteroStatus,
} from "@drone/shared";
import { lazy, Suspense, useCallback, useEffect, useMemo, useState } from "react";
import { getPi } from "../../api";
import { useT } from "../../i18n";
import { PluginEntryHost, usePluginEntries } from "../../plugins/PluginRegions";
import { UI_REGIONS } from "../../plugins/slots";
import { useSessionsStore } from "../../stores/sessions";
import { useSettingsStore } from "../../stores/settings";
import { type CapabilityDrawer, useUiStore } from "../../stores/ui";
import { useUiPluginsStore } from "../../stores/ui-plugins";
import { RefreshIcon } from "../icons";
import { PageHeader, PageShell } from "../ui/PageHeader";
import type { CapabilityRow, CapabilityStatus } from "./CapabilityListRow";
import { ConnectorsSection } from "./ConnectorsSection";
import { McpSection } from "./McpSection";
import { PluginSourcesSection } from "./PluginSourcesSection";
import { SkillsSection, skillSource } from "./SkillsSection";

export { type CapabilityStatus, statusTone } from "./CapabilityListRow";
export { skillSource };

const ExtensionsPanel = lazy(() =>
	import("../settings/extensions/ExtensionsPanel").then((m) => ({ default: m.ExtensionsPanel })),
);
const InstitutionalAccessSection = lazy(() =>
	import("../knowledge/InstitutionalAccessSection").then((m) => ({ default: m.InstitutionalAccessSection })),
);
const KnowledgePanel = lazy(() =>
	import("../knowledge/KnowledgePanel").then((m) => ({ default: m.KnowledgePanel })),
);
const ZoteroPanel = lazy(() => import("../knowledge/ZoteroPanel").then((m) => ({ default: m.ZoteroPanel })));
const McpPanel = lazy(() => import("../settings/McpPanel").then((m) => ({ default: m.McpPanel })));
const SkillsPanel = lazy(() => import("../settings/SkillsPanel").then((m) => ({ default: m.SkillsPanel })));

export type CapabilitySection = "market" | "connectors" | "mcp" | "skills";

export function mcpCapabilityStatus(
	status: McpServerRuntimeStatus | null,
	enabled: boolean,
): CapabilityStatus {
	if (!enabled || status === "disabled") return "disabled";
	if (status === "connected") return "running";
	if (status === "cached") return "available";
	if (status === "needs-auth" || status === "blocked") return "permission";
	if (status === "failed") return "error";
	return "configure";
}

export function cloudCapabilityStatus(status: KnowledgeCloudStatus | null): CapabilityStatus {
	if (!status) return "configure";
	if (status.mode === "disabled") return "disabled";
	if (status.mode === "ready") return "available";
	if (status.mode === "read-only" || status.mode === "unauthorized") return "permission";
	if (status.mode === "offline" || status.mode === "error") return "stale";
	return "configure";
}

export function zoteroCapabilityStatus(status: ZoteroStatus | null, enabled = true): CapabilityStatus {
	if (!enabled) return "disabled";
	if (!status) return "configure";
	if (status.localApiReachable) return "running";
	return status.desktopDetected ? "stale" : "configure";
}

export function capabilitySectionKind(section: CapabilitySection): CapabilityRow["kind"] | null {
	if (section === "connectors") return "connector";
	if (section === "mcp") return "mcp";
	return null;
}

function useSkillsConnectionsData() {
	const cwd = useSessionsStore((state) => state.cwd);
	const refreshSettings = useSettingsStore((state) => state.refresh);
	const loadPlugins = useUiPluginsStore((state) => state.loadAll);
	const [mcp, setMcp] = useState<McpStatus | null>(null);
	const [zotero, setZotero] = useState<ZoteroStatus | null>(null);
	const [zoteroLocal, setZoteroLocal] = useState<ZoteroLocalWriteStatus | null>(null);
	const [institutional, setInstitutional] = useState<InstitutionalStatus | null>(null);
	const [repositories, setRepositories] = useState<SkillRepositoryRecord[]>([]);
	const [loading, setLoading] = useState(true);
	const [error, setError] = useState<string | null>(null);

	const refresh = useCallback(async () => {
		setLoading(true);
		setError(null);
		const pi = getPi();
		const results = await Promise.allSettled([
			refreshSettings(),
			loadPlugins(),
			pi.getMcpStatus(cwd ?? undefined),
			pi.getZoteroStatus(),
			pi.getZoteroLocalWrite(),
			pi.getInstitutionalStatus(),
			typeof pi.listSkillRepositories === "function" ? pi.listSkillRepositories() : Promise.resolve([]),
		]);
		const [settingsRes, , mcpRes, zoteroRes, localRes, instRes, repoRes] = results;
		if (mcpRes.status === "fulfilled") setMcp(mcpRes.value);
		if (zoteroRes.status === "fulfilled") setZotero(zoteroRes.value);
		if (localRes.status === "fulfilled") setZoteroLocal(localRes.value);
		if (instRes.status === "fulfilled") setInstitutional(instRes.value);
		if (repoRes.status === "fulfilled") setRepositories(repoRes.value);
		const failed = results.find((r) => r.status === "rejected");
		if (failed?.status === "rejected" && settingsRes.status === "rejected") {
			setError(failed.reason instanceof Error ? failed.reason.message : String(failed.reason));
		}
		setLoading(false);
	}, [cwd, loadPlugins, refreshSettings]);

	useEffect(() => {
		void refresh();
		return window.pi.onMcpEvent((event) => {
			if (event.cwd === cwd) setMcp(event.status);
		});
	}, [cwd, refresh]);

	return {
		cwd,
		mcp,
		setMcp,
		zotero,
		zoteroLocal,
		institutional,
		repositories,
		setRepositories,
		loading,
		error,
		setError,
		refresh,
	};
}

/**
 * 技能与连接页（#13 #14 #15 #16 #30 整体重写）：
 * - 顶部响应式分段 Tab 替代旧版左侧窄栏，全屏与非全屏均对齐居中；
 * - UI 插件开关内嵌进插件栏，移除突兀独立侧抽屉；
 * - 恢复完整「连接器」栏，MCP 栏支持应用内浏览与一键安装官方参考服务器。
 */
export function SkillsConnectionsView() {
	const t = useT();
	const pluginSections = usePluginEntries(UI_REGIONS.SkillsSection);
	const requestedDrawer = useUiStore((state) => state.capabilityDrawer);
	const clearRequestedDrawer = useUiStore((state) => state.setCapabilityDrawer);
	const data = useSkillsConnectionsData();
	const [section, setSection] = useState<CapabilitySection>("market");
	const [pendingMcp, setPendingMcp] = useState<string | null>(null);
	const [drawer, setDrawer] = useState<CapabilityDrawer | null>(null);

	useEffect(() => {
		if (!requestedDrawer) return;
		// #13: uiPlugins 已内嵌进插件栏，不再弹出突兀的独立抽屉
		if (requestedDrawer === "uiPlugins") setSection("market");
		else setDrawer(requestedDrawer);
		clearRequestedDrawer(null);
	}, [clearRequestedDrawer, requestedDrawer]);

	const mcpRows = useMemo<CapabilityRow[]>(
		() =>
			(data.mcp?.servers ?? []).map((server) => ({
				id: `mcp:${server.name}`,
				kind: "mcp" as const,
				name: server.name,
				description: t("skillsConnections.mcpDescription", { count: server.toolCount }),
				scope: t("skillsConnections.mcpScope"),
				status: mcpCapabilityStatus(server.status, !server.disabled),
				action: server.name,
			})),
		[data.mcp, t],
	);

	const toggleMcp = (serverName: string, enabled: boolean) => {
		setPendingMcp(serverName);
		void getPi()
			.setMcpServerEnabled(serverName, enabled, data.cwd ?? undefined)
			.then(() => getPi().getMcpStatus(data.cwd ?? undefined))
			.then(data.setMcp)
			.catch((reason) => data.setError(reason instanceof Error ? reason.message : String(reason)))
			.finally(() => setPendingMcp(null));
	};

	return (
		<PageShell testId="skills-connections-view">
			{pluginSections.map((entry) => (
				<section key={entry.id} className="mb-4" data-plugin={entry.pluginName}>
					<PluginEntryHost entry={entry} />
				</section>
			))}
			<PageHeader
				title={t("skillsConnections.title")}
				description={t("skillsConnections.description")}
				actions={
					<button
						type="button"
						className="inline-flex items-center gap-2 rounded-lg border border-border bg-surface px-3 py-2 text-xs font-medium text-ink-2 transition-colors hover:bg-hover disabled:opacity-50"
						onClick={() => void data.refresh()}
						disabled={data.loading}
					>
						<RefreshIcon size={13} className={data.loading ? "animate-spin" : ""} />
						{t("skillsConnections.checkAll")}
					</button>
				}
			/>

			<nav
				className="mt-6 inline-flex flex-wrap items-center gap-1 rounded-xl border border-border bg-surface p-1 shadow-soft"
				aria-label={t("skillsConnections.filters")}
			>
				{(
					[
						["market", "market"],
						["connectors", "connector"],
						["mcp", "mcp"],
						["skills", "skill"],
					] as const
				).map(([id, label]) => (
					<button
						key={id}
						type="button"
						className={`rounded-lg px-4 py-2 text-[13px] transition-colors ${
							section === id ? "bg-ink font-medium text-on-ink" : "text-ink-dim hover:bg-hover hover:text-ink"
						}`}
						onClick={() => setSection(id)}
						aria-current={section === id ? "page" : undefined}
					>
						{t(`skillsConnections.filter.${label}` as never)}
					</button>
				))}
			</nav>

			{data.error && (
				<p className="mt-4 rounded-xl border border-danger/20 bg-danger/5 px-4 py-3 text-xs text-danger">
					{data.error}
				</p>
			)}

			<main className="mt-5 min-w-0">
				{section === "market" && <PluginSourcesSection />}
				{section === "connectors" && (
					<ConnectorsSection
						zotero={data.zotero}
						zoteroLocal={data.zoteroLocal}
						cloud={null}
						institutional={data.institutional}
						zoteroStatus={zoteroCapabilityStatus(data.zotero)}
						cloudStatus={cloudCapabilityStatus(null)}
						onOpenDrawer={setDrawer}
					/>
				)}
				{section === "mcp" && (
					<McpSection
						mcp={data.mcp}
						rows={mcpRows}
						loading={data.loading}
						pendingMcp={pendingMcp}
						onToggleMcp={toggleMcp}
						onOpenDrawer={setDrawer}
						onRefresh={data.refresh}
						onError={data.setError}
					/>
				)}
				{section === "skills" && (
					<SkillsSection
						repositories={data.repositories}
						onRepositoriesChange={data.setRepositories}
						onError={data.setError}
					/>
				)}
			</main>

			{drawer && (
				<aside
					className="fixed inset-y-0 right-0 z-30 w-[min(520px,92vw)] overflow-y-auto border-l border-border bg-surface p-5 shadow-2xl"
					aria-label={t("skillsConnections.drawerTitle")}
				>
					<div className="mb-4 flex items-center justify-between gap-3 border-b border-border pb-3">
						<h2 className="text-sm font-semibold text-ink">{t("skillsConnections.drawerTitle")}</h2>
						<button
							type="button"
							className="rounded-lg px-2 py-1 text-ink-faint hover:bg-hover"
							onClick={() => setDrawer(null)}
							aria-label={t("common.close")}
						>
							✕
						</button>
					</div>
					<Suspense fallback={<p className="text-xs text-ink-faint">{t("skillsConnections.loading")}</p>}>
						{drawer === "skills" && <SkillsPanel />}
						{drawer === "mcp" && <McpPanel />}
						{drawer === "extensions" && <ExtensionsPanel />}
						{drawer === "zotero" && <ZoteroPanel />}
						{drawer === "institutional" && <InstitutionalAccessSection />}
						{drawer === "knowledge" && <KnowledgePanel />}
					</Suspense>
				</aside>
			)}
		</PageShell>
	);
}
