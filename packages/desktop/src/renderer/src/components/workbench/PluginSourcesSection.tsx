import {
	type ConfiguredPackageInfo,
	type HostPluginPackage,
	npmPackageName,
	type PiPluginSourceEntry,
	type RegistryPluginMetadata,
	type UiPluginInfo,
} from "@drone/shared";
import { useEffect, useMemo, useState } from "react";
import { useT } from "../../i18n";
import { selectLifecycleReceipt, useCatalogStore } from "../../stores/catalog";
import { useSettingsStore } from "../../stores/settings";
import { useUiPluginsStore } from "../../stores/ui-plugins";
import { BrowseSection } from "../settings/extensions/BrowseSection";
import { LoadedSection } from "../settings/extensions/LoadedSection";
import { PackageLifecycleDetails } from "../settings/extensions/PackageLifecycleDetails";
import { PluginDirectoryGrantsSection } from "../settings/PluginDirectoryGrantsSection";
import { Switch } from "../ui/Switch";
import { DronePackageRow, packageState } from "./DronePackageRow";
import { UiPluginsBatchModal } from "./UiPluginsBatchModal";

const emptyConfigured: ConfiguredPackageInfo[] = [];
const emptyHosts: HostPluginPackage[] = [];

function packageEntry(
	packageName: string,
	host?: HostPluginPackage,
	registry?: RegistryPluginMetadata | null,
): PiPluginSourceEntry {
	const declared = host ? (host.manifestDeclared ? host : undefined) : (registry ?? undefined);
	const packageKind = host?.packageKind ?? registry?.packageKind ?? "pi";
	return {
		packageName,
		version: host?.version ?? registry?.version,
		description: host?.description ?? registry?.description,
		sources: ["drone"],
		packageKind,
		capabilities: declared?.capabilities ?? [],
		tools: declared?.tools ?? [],
		permissions: declared?.permissions,
		piExtensions: [],
		piSkills: [],
		piPrompts: [],
		uiContribution: packageKind === "desktop-ui",
		pluginApi: host?.pluginApi,
		piApiVersion: host?.piApiVersion,
		minHostVersion: host?.minHostVersion,
		hosts: host ? (host.manifestDeclared ? (host.hosts ?? []) : []) : (registry?.hosts ?? []),
		declarationSource: host ? "installed" : registry ? "registry" : "fallback",
		manifestDeclared: declared?.manifestDeclared === true,
	};
}

function configuredName(item: ConfiguredPackageInfo) {
	return npmPackageName(item.source) ?? item.source;
}

/**
 * The Drone packages this page manages: the host's live first-party rows and the
 * user's configured `@gyoungwe/*` packages. The host names no package, so an
 * empty install shows an empty list rather than a static catalog.
 */
function useManagedPackageNames(): string[] {
	const configured = useCatalogStore((state) => state.configuredPackages) ?? emptyConfigured;
	const hosts = useSettingsStore((state) => state.hostPlugins) ?? emptyHosts;
	const key = [
		...new Set([
			...hosts.filter(({ status }) => status !== "unavailable").map(({ name }) => name),
			...configured.map(configuredName).filter((name) => name.startsWith("@gyoungwe/")),
		]),
	]
		.sort()
		.join("|");
	return useMemo(() => (key ? key.split("|") : []), [key]);
}

export function usePluginInventory() {
	const configured = useCatalogStore((state) => state.configuredPackages) ?? emptyConfigured;
	const hosts = useSettingsStore((state) => state.hostPlugins) ?? emptyHosts;
	const uiPlugins = useUiPluginsStore((state) => state.plugins);
	const metadata = useCatalogStore((state) => state.pluginMetadata);
	const checkLatestVersions = useCatalogStore((state) => state.checkLatestVersions);
	const loadPluginMetadata = useCatalogStore((state) => state.loadPluginMetadata);
	const packageNames = useManagedPackageNames();
	const stateOf = (name: string) =>
		packageState(
			name,
			configured,
			hosts.find((host) => host.name === name),
			uiPlugins,
		);
	const entries = packageNames.map((name) =>
		packageEntry(
			name,
			hosts.find((item) => item.name === name),
			metadata[name],
		),
	);
	const otherConfigured = configured.filter((item) => !packageNames.includes(configuredName(item)));
	const installedNames = [...new Set([...packageNames, ...configured.map(configuredName)])]
		.filter((name) => !stateOf(name).builtin)
		.sort()
		.join("|");
	useEffect(() => {
		if (installedNames) void checkLatestVersions(installedNames.split("|"));
	}, [checkLatestVersions, installedNames]);
	useEffect(() => {
		if (packageNames.length) void loadPluginMetadata(packageNames);
	}, [loadPluginMetadata, packageNames]);
	const rank = ({ packageName }: PiPluginSourceEntry) => {
		const state = stateOf(packageName);
		return state.builtin ? 0 : state.installed ? 1 : 2;
	};
	const orderedEntries = [...entries].sort((left, right) => rank(left) - rank(right));
	return { orderedEntries, hosts, otherConfigured, uiPlugins };
}

export function ConfiguredRow({ configured }: { configured: ConfiguredPackageInfo }) {
	const t = useT();
	const name = configuredName(configured);
	const receipt = useCatalogStore((state) => selectLifecycleReceipt(state, name, configured));
	return (
		<li className="flex items-start gap-3 py-3">
			<div className="min-w-0 flex-1">
				<p className="truncate text-sm font-medium text-ink">{name}</p>
				<PackageLifecycleDetails receipt={receipt} context="skillsConnections" />
				<PluginDirectoryGrantsSection pluginId={name} />
			</div>
			<span className="shrink-0 text-xs text-ink-faint">
				{t("skillsConnections.installed")} · {configured.scope}
			</span>
		</li>
	);
}

export function DesktopUiRow({ plugin }: { plugin: UiPluginInfo }) {
	const t = useT();
	const setEnabled = useUiPluginsStore((state) => state.setPluginEnabled);
	return (
		<li className="flex items-center gap-3 py-3">
			<div className="min-w-0 flex-1">
				<p className="truncate text-sm font-medium text-ink">{plugin.displayName ?? plugin.name}</p>
				<p className="mt-1 text-xs text-ink-faint">Desktop UI</p>
			</div>
			<Switch
				checked={plugin.enabled}
				disabled={Boolean(plugin.invalidReason || plugin.buildError)}
				onCheckedChange={(enabled) => void setEnabled(plugin.name, enabled)}
				aria-label={t(plugin.enabled ? "skillsConnections.disable" : "skillsConnections.enable")}
			/>
		</li>
	);
}

export function UiExtensionsBar() {
	const t = useT();
	const config = useUiPluginsStore((state) => state.config);
	const plugins = useUiPluginsStore((state) => state.plugins);
	const setMaster = useUiPluginsStore((state) => state.setMaster);
	const setPluginEnabled = useUiPluginsStore((state) => state.setPluginEnabled);
	const openDir = useUiPluginsStore((state) => state.openDir);
	const [batchOpen, setBatchOpen] = useState(false);
	const [applying, setApplying] = useState(false);
	const enabledCount = plugins.filter((plugin) => plugin.enabled).length;

	const handleMasterToggle = (enabled: boolean) => {
		if (enabled && plugins.length > 1) {
			setBatchOpen(true);
			return;
		}
		void setMaster(enabled);
	};

	const applySelection = async (selected: ReadonlySet<string>) => {
		setApplying(true);
		try {
			// 先停用未勾选插件，再开启总开关并启用勾选插件，避免未选插件触发多余权限弹窗
			for (const plugin of plugins) {
				if (plugin.enabled && !selected.has(plugin.name)) {
					await setPluginEnabled(plugin.name, false);
				}
			}
			await setMaster(selected.size > 0);
			for (const plugin of plugins) {
				if (!plugin.enabled && selected.has(plugin.name)) {
					await setPluginEnabled(plugin.name, true);
				}
			}
			setBatchOpen(false);
		} finally {
			setApplying(false);
		}
	};

	return (
		<>
			<div
				className="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-canvas/60 px-4 py-3"
				data-testid="ui-plugins-inline-bar"
			>
				<div className="min-w-0 flex-1">
					<div className="flex flex-wrap items-center gap-2">
						<span className="text-[13px] font-medium text-ink">
							{t("skillsConnections.uiPluginsInlineTitle")}
						</span>
						<span className="rounded-full bg-hover px-2 py-0.5 text-[11px] tabular-nums text-ink-dim">
							{t("skillsConnections.uiPluginsInlineCount", { enabled: enabledCount, total: plugins.length })}
						</span>
					</div>
					<p className="mt-0.5 text-[11px] text-ink-dim">{t("skillsConnections.uiPluginsInlineHint")}</p>
				</div>
				<div className="flex shrink-0 items-center gap-2">
					{plugins.length > 0 && (
						<button
							type="button"
							className="rounded-lg border border-border bg-surface px-3 py-1 text-[12px] text-ink-2 transition-colors hover:bg-hover hover:text-ink"
							onClick={() => setBatchOpen(true)}
						>
							{t("skillsConnections.uiPluginsBatchPick")}
						</button>
					)}
					<button
						type="button"
						className="rounded-lg border border-border bg-surface px-3 py-1 text-[12px] text-ink-2 transition-colors hover:bg-hover hover:text-ink"
						onClick={() => void openDir()}
					>
						{t("skillsConnections.uiPluginsOpenDir")}
					</button>
					<Switch
						checked={config.enabled}
						onCheckedChange={handleMasterToggle}
						aria-label={t("skillsConnections.uiPluginsInlineTitle")}
					/>
				</div>
			</div>
			{batchOpen && (
				<UiPluginsBatchModal
					plugins={plugins}
					busy={applying}
					onClose={() => setBatchOpen(false)}
					onApply={(selected) => void applySelection(selected)}
				/>
			)}
		</>
	);
}

function PluginsCard() {
	const t = useT();
	const { orderedEntries, hosts, otherConfigured, uiPlugins } = usePluginInventory();
	const uiMasterOn = useUiPluginsStore((state) => state.config.enabled);
	return (
		<section
			className="rounded-2xl border border-border bg-surface p-5 shadow-soft"
			data-testid="plugins-card"
		>
			<h2 className="text-[14px] font-semibold text-ink">{t("skillsConnections.pluginsCardTitle")}</h2>
			<p className="mt-1 text-[12px] text-ink-dim">{t("skillsConnections.pluginsCardHint")}</p>
			<UiExtensionsBar />
			<ul className="mt-3 divide-y divide-border">
				{orderedEntries.map((entry) => (
					<DronePackageRow
						key={entry.packageName}
						entry={entry}
						host={hosts.find((item) => item.name === entry.packageName)}
					/>
				))}
				{otherConfigured.map((item) => (
					<ConfiguredRow key={`${item.source}:${item.scope}`} configured={item} />
				))}
				{uiMasterOn && uiPlugins.map((plugin) => <DesktopUiRow key={`ui:${plugin.name}`} plugin={plugin} />)}
			</ul>
		</section>
	);
}

export function PluginSourcesSection() {
	const t = useT();
	const packageNames = useManagedPackageNames();
	return (
		<div className="space-y-5" data-testid="plugin-sources-section">
			<PluginsCard />
			<details className="rounded-2xl border border-border bg-surface px-4 py-4">
				<summary className="cursor-pointer text-sm font-medium text-ink">
					{t("settings.extensions.tab.loaded")}
				</summary>
				<p className="mt-2 text-xs text-ink-dim">
					{t("pluginSandbox.title")} · {t("pluginSandbox.networkPermission")}
				</p>
				<LoadedSection />
			</details>
			<section className="rounded-2xl border border-border bg-surface px-4 py-4">
				<h2 className="text-sm font-medium text-ink">{t("skillsConnections.piMarket")}</h2>
				<p className="mt-1 text-xs text-ink-dim">{t("skillsConnections.piMarketHint")}</p>
				<div className="mt-3">
					<BrowseSection extensionsOnly excludePackageNames={packageNames} />
				</div>
			</section>
		</div>
	);
}
