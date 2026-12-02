import {
	type ConfiguredPackageInfo,
	type HostPluginPackage,
	npmPackageName,
	type PiPluginSourceEntry,
	type PluginDirectoryGrant,
	type UiPluginInfo,
} from "@drone/shared";
import { useCallback, useEffect, useMemo, useState } from "react";
import { getPi } from "../../api";
import { useT } from "../../i18n";
import { useCatalogStore } from "../../stores/catalog";
import { useSessionsStore } from "../../stores/sessions";
import { useSettingsStore } from "../../stores/settings";
import { useUiStore } from "../../stores/ui";
import { useUiPluginsStore } from "../../stores/ui-plugins";
import { DronePackageRow, packageState } from "../workbench/DronePackageRow";
import {
	ConfiguredRow,
	DesktopUiRow,
	UiExtensionsBar,
	usePluginInventory,
} from "../workbench/PluginSourcesSection";

function OrphanedDirectoryGrantsCard({ installedIds }: { installedIds: ReadonlySet<string> }) {
	const t = useT();
	const [grants, setGrants] = useState<PluginDirectoryGrant[]>([]);
	const [error, setError] = useState<string | null>(null);

	const load = useCallback(() => {
		void getPi()
			.listPluginDirectoryGrants()
			.then(
				(all) => setGrants(all.filter((grant) => !installedIds.has(grant.pluginId))),
				() => setGrants([]),
			);
	}, [installedIds]);

	useEffect(load, [load]);

	const revoke = async (grant: PluginDirectoryGrant) => {
		setError(null);
		try {
			await getPi().revokePluginDirectoryGrant({ pluginId: grant.pluginId, kind: grant.kind });
		} catch (failure) {
			setError(failure instanceof Error ? failure.message : String(failure));
		}
		load();
	};

	if (grants.length === 0) return null;

	return (
		<section
			className="rounded-xl border border-border bg-surface p-4"
			data-testid="orphaned-plugin-grants-card"
		>
			<h3 className="text-[13px] font-semibold text-ink">{t("settings.plugins.orphanedGrantsTitle")}</h3>
			<p className="mt-1 text-[12px] text-ink-dim">{t("settings.plugins.orphanedGrantsHint")}</p>
			{error && <p className="mt-2 text-[11px] text-danger">{error}</p>}
			<div className="mt-3 flex flex-col gap-2">
				{grants.map((grant) => (
					<div
						key={`${grant.pluginId}\t${grant.kind}`}
						className="flex items-center justify-between gap-3 rounded-xl border border-border bg-canvas/60 px-3 py-2"
					>
						<div className="min-w-0 flex-1">
							<div className="flex flex-wrap items-center gap-2">
								<span className="truncate font-mono text-[12px] font-medium text-ink">{grant.pluginId}</span>
								<span className="rounded-full bg-hover px-2 py-0.5 text-[11px] text-ink-dim">
									{t(`settings.uiPlugins.directoryGrantKind.${grant.kind}`)}
								</span>
							</div>
							{grant.paths.map((path) => (
								<div key={path} className="mt-1 truncate font-mono text-[11px] text-ink-dim" title={path}>
									{path}
								</div>
							))}
						</div>
						<button
							type="button"
							className="shrink-0 rounded-lg border border-border bg-surface px-3 py-1 text-[12px] text-ink-2 transition-colors hover:border-border-strong hover:bg-hover hover:text-ink"
							onClick={() => void revoke(grant)}
						>
							{t("settings.uiPlugins.directoryGrantRevoke")}
						</button>
					</div>
				))}
			</div>
		</section>
	);
}

function InstalledPluginsCard({
	installedEntries,
	hosts,
	otherConfigured,
	uiPlugins,
	uiMasterOn,
	onOpenSkillsHub,
}: {
	installedEntries: readonly PiPluginSourceEntry[];
	hosts: readonly HostPluginPackage[];
	otherConfigured: readonly ConfiguredPackageInfo[];
	uiPlugins: readonly UiPluginInfo[];
	uiMasterOn: boolean;
	onOpenSkillsHub: () => void;
}) {
	const t = useT();
	const hasAnyInstalled =
		installedEntries.length > 0 || otherConfigured.length > 0 || (uiMasterOn && uiPlugins.length > 0);
	return (
		<section className="rounded-xl border border-border bg-surface p-4">
			<h3 className="text-[13px] font-semibold text-ink">{t("settings.plugins.installedTitle")}</h3>
			<p className="mt-1 text-[12px] text-ink-dim">{t("settings.plugins.installedHint")}</p>
			<UiExtensionsBar />
			{hasAnyInstalled ? (
				<ul className="mt-3 divide-y divide-border">
					{installedEntries.map((entry) => (
						<DronePackageRow
							key={entry.packageName}
							entry={entry}
							host={hosts.find((item) => item.name === entry.packageName)}
						/>
					))}
					{otherConfigured.map((item) => (
						<ConfiguredRow key={`${item.source}:${item.scope}`} configured={item} />
					))}
					{uiMasterOn &&
						uiPlugins.map((plugin) => <DesktopUiRow key={`ui:${plugin.name}`} plugin={plugin} />)}
				</ul>
			) : (
				<div className="mt-4 rounded-xl border border-dashed border-border px-4 py-6 text-center">
					<p className="text-[12px] text-ink-dim">{t("settings.plugins.empty")}</p>
					<button
						type="button"
						className="mt-3 rounded-lg bg-ink px-3 py-1 text-[12px] font-medium text-on-ink transition-opacity hover:opacity-90"
						onClick={onOpenSkillsHub}
					>
						{t("settings.plugins.openSkillsHub")}
					</button>
				</div>
			)}
		</section>
	);
}

/**
 * 设置 → 插件：管理已安装插件的启停、版本、声明权限与目录授权（含已卸载插件残留授权清理）。
 * 与「技能与连接」的分工：此处管已装插件治理，发现/市场/连接器/MCP/技能留在「技能与连接」。
 */
export function PluginsPanel() {
	const t = useT();
	const activeSessionId = useSessionsStore((s) => s.activeSessionId);
	const refreshSessionResources = useSettingsStore((s) => s.refreshSessionResources);
	const setSettingsOpen = useSettingsStore((s) => s.setOpen);
	const setView = useUiStore((s) => s.setView);
	const configured = useCatalogStore((s) => s.configuredPackages);
	const refreshConfigured = useCatalogStore((s) => s.refreshConfiguredPackages);
	const loadUiPlugins = useUiPluginsStore((s) => s.loadAll);
	const uiMasterOn = useUiPluginsStore((s) => s.config.enabled);

	useEffect(() => {
		void refreshConfigured();
		void loadUiPlugins();
		if (activeSessionId) void refreshSessionResources(activeSessionId);
	}, [activeSessionId, refreshConfigured, loadUiPlugins, refreshSessionResources]);

	const { orderedEntries, hosts, otherConfigured, uiPlugins } = usePluginInventory();
	const installedEntries = useMemo(
		() =>
			orderedEntries.filter(
				(entry) =>
					packageState(
						entry.packageName,
						configured ?? [],
						hosts.find((host) => host.name === entry.packageName),
						uiPlugins,
					).installed,
			),
		[configured, hosts, orderedEntries, uiPlugins],
	);
	const installedIds = useMemo(() => {
		const ids = new Set<string>();
		for (const entry of installedEntries) ids.add(entry.packageName);
		for (const item of otherConfigured) ids.add(npmPackageName(item.source) ?? item.source);
		for (const plugin of uiPlugins) {
			ids.add(plugin.name);
			if (plugin.packageName) ids.add(plugin.packageName);
		}
		return ids;
	}, [installedEntries, otherConfigured, uiPlugins]);

	const openSkillsConnections = () => {
		setSettingsOpen(false);
		setView("skills");
	};

	return (
		<div className="space-y-4" data-testid="settings-plugins-panel">
			<div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-canvas/60 px-4 py-3">
				<p className="min-w-0 flex-1 text-[12px] leading-relaxed text-ink-dim">
					{t("settings.plugins.scopeHint")}
				</p>
				<button
					type="button"
					className="shrink-0 rounded-lg border border-border bg-surface px-3 py-1 text-[12px] font-medium text-ink transition-colors hover:bg-hover"
					onClick={openSkillsConnections}
				>
					{t("settings.plugins.openSkillsHub")}
				</button>
			</div>
			<InstalledPluginsCard
				installedEntries={installedEntries}
				hosts={hosts}
				otherConfigured={otherConfigured}
				uiPlugins={uiPlugins}
				uiMasterOn={uiMasterOn}
				onOpenSkillsHub={openSkillsConnections}
			/>
			<OrphanedDirectoryGrantsCard installedIds={installedIds} />
		</div>
	);
}
