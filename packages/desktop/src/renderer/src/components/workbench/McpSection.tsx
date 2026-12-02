import { MARKET_RESOURCE_LINKS, MCP_PRESETS, type McpPreset, type McpStatus } from "@drone/shared";
import { useMemo, useState } from "react";
import { getPi } from "../../api";
import { useI18nStore, useT } from "../../i18n";
import { useSessionsStore } from "../../stores/sessions";
import type { CapabilityDrawer } from "../../stores/ui";
import { GearIcon, RefreshIcon, SearchIcon } from "../icons";
import { CapabilityListRow, type CapabilityRow } from "./CapabilityListRow";

type ReferenceFilter = "all" | "reference" | "browser";

function ReferencePresetCard({
	preset,
	installed,
	disabled,
	busy,
	onInstall,
}: {
	preset: McpPreset;
	installed: boolean;
	disabled: boolean;
	busy: boolean;
	onInstall: (preset: McpPreset) => void;
}) {
	const t = useT();
	const lang = useI18nStore((s) => (s.language === "zh" ? "zh" : "en"));
	const commandLine = `${preset.server.command} ${preset.server.args.join(" ")}`;

	return (
		<li className="flex flex-col justify-between rounded-xl border border-border bg-canvas/50 p-4 transition-colors hover:border-border-strong">
			<div>
				<div className="flex items-start justify-between gap-2">
					<div className="min-w-0">
						<p className="truncate text-[13px] font-semibold text-ink">{preset.label[lang]}</p>
						<p className="mt-0.5 truncate font-mono text-[11px] text-ink-faint">{preset.packageName}</p>
					</div>
					<span className="shrink-0 rounded-full border border-border bg-surface px-2 py-0.5 text-[10px] text-ink-dim">
						{preset.transport}
					</span>
				</div>
				<p className="mt-2 line-clamp-3 text-[12px] leading-relaxed text-ink-dim">
					{preset.description[lang]}
				</p>
				{preset.permissionsHint && (
					<p className="mt-2 text-[11px] text-ink-faint">{preset.permissionsHint[lang]}</p>
				)}
				<div className="mt-2 rounded-lg border border-border bg-surface px-2 py-1 font-mono text-[11px] text-ink-2">
					<span className="mr-1 font-sans text-[10px] text-ink-faint">
						{t("skillsConnections.mcpInspectCommand")}:
					</span>
					<span className="break-all">{commandLine}</span>
				</div>
			</div>
			<div className="mt-3 flex items-center justify-between gap-2 border-t border-border pt-3">
				<button
					type="button"
					className="text-[11px] text-ink-dim underline-offset-2 transition-colors hover:text-ink hover:underline"
					onClick={() => void getPi().openExternal(preset.homepage)}
				>
					{t("skillsConnections.mcpSourceRepo")}
				</button>
				<button
					type="button"
					disabled={busy || (installed && !disabled)}
					className={`rounded-lg px-3 py-1 text-[12px] font-medium transition-colors disabled:opacity-50 ${
						installed && !disabled
							? "border border-border bg-surface text-ok"
							: "bg-ink text-on-ink hover:opacity-90"
					}`}
					onClick={() => onInstall(preset)}
				>
					{busy
						? t("skillsConnections.mcpInstalling")
						: installed && !disabled
							? t("skillsConnections.mcpInstalled")
							: installed && disabled
								? t("skillsConnections.mcpReenable")
								: t("skillsConnections.mcpInstall")}
				</button>
			</div>
		</li>
	);
}

function McpReferenceCatalogCard({
	serverStateByName,
	installingId,
	onInstall,
}: {
	serverStateByName: Map<string, { installed: boolean; disabled: boolean }>;
	installingId: string | null;
	onInstall: (preset: McpPreset) => void;
}) {
	const t = useT();
	const [query, setQuery] = useState("");
	const [filter, setFilter] = useState<ReferenceFilter>("all");

	const filteredPresets = useMemo(() => {
		const q = query.trim().toLowerCase();
		return MCP_PRESETS.filter((preset) => {
			if (filter !== "all" && preset.category !== filter) return false;
			if (!q) return true;
			const hay =
				`${preset.name} ${preset.packageName} ${preset.label.zh} ${preset.label.en} ${preset.description.zh} ${preset.description.en}`.toLowerCase();
			return hay.includes(q);
		});
	}, [filter, query]);

	return (
		<section
			className="overflow-hidden rounded-2xl border border-border bg-surface shadow-soft"
			data-testid="mcp-reference-catalog"
		>
			<div className="border-b border-border px-5 py-4">
				<h2 className="text-[14px] font-semibold text-ink">{t("skillsConnections.mcpReferenceTitle")}</h2>
				<p className="mt-1 text-[12px] text-ink-dim">{t("skillsConnections.mcpReferenceHint")}</p>
				<div className="mt-3 flex flex-wrap items-center gap-2">
					<div className="relative min-w-[220px] flex-1">
						<SearchIcon className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-ink-faint" />
						<input
							className="w-full rounded-lg border border-border bg-canvas py-2 pl-9 pr-3 text-[12px] text-ink outline-none placeholder:text-ink-faint focus:border-border-strong"
							value={query}
							onChange={(event) => setQuery(event.target.value)}
							placeholder={t("skillsConnections.mcpReferenceSearch")}
						/>
					</div>
					<div className="inline-flex rounded-lg border border-border bg-canvas p-0.5 text-[12px]">
						{(
							[
								["all", "skillsConnections.mcpReferenceFilterAll"],
								["reference", "skillsConnections.mcpReferenceFilterOfficial"],
								["browser", "skillsConnections.mcpReferenceFilterBrowser"],
							] as const
						).map(([id, labelKey]) => (
							<button
								key={id}
								type="button"
								className={`rounded-md px-3 py-1 font-medium transition-colors ${
									filter === id ? "bg-ink text-on-ink" : "text-ink-dim hover:text-ink"
								}`}
								onClick={() => setFilter(id)}
							>
								{t(labelKey)}
							</button>
						))}
					</div>
				</div>
			</div>
			<ul className="grid gap-3 p-5 md:grid-cols-2">
				{filteredPresets.map((preset) => {
					const state = serverStateByName.get(preset.name);
					return (
						<ReferencePresetCard
							key={preset.id}
							preset={preset}
							installed={Boolean(state?.installed)}
							disabled={Boolean(state?.disabled)}
							busy={installingId === preset.id}
							onInstall={onInstall}
						/>
					);
				})}
			</ul>
			<div className="flex flex-wrap items-center gap-3 border-t border-border bg-canvas/40 px-5 py-3 text-xs text-ink-faint">
				<span>{t("skillsConnections.mcpDirectories")}</span>
				{MARKET_RESOURCE_LINKS.filter((resource) => resource.kind.startsWith("mcp")).map((resource) => (
					<button
						key={resource.id}
						type="button"
						className="text-ink-2 underline-offset-2 hover:text-ink hover:underline"
						title={resource.description}
						onClick={() => void getPi().openExternal(resource.url)}
					>
						{resource.name}
					</button>
				))}
			</div>
		</section>
	);
}

/**
 * 「MCP」栏目（#15 完整重写）：
 * 1. 已配置 MCP 服务器列表 + 启停开关 + 刷新 / 打开 mcp.json / 探测维护入口；
 * 2. 应用内官方 MCP 参考服务器目录（搜索、分类、查看启动命令、一键安装到 mcp.json）。
 */
export function McpSection({
	mcp,
	rows,
	loading,
	pendingMcp,
	onToggleMcp,
	onOpenDrawer,
	onRefresh,
	onError,
}: {
	mcp: McpStatus | null;
	rows: CapabilityRow[];
	loading: boolean;
	pendingMcp: string | null;
	onToggleMcp: (serverName: string, enabled: boolean) => void;
	onOpenDrawer: (drawer: CapabilityDrawer) => void;
	onRefresh: () => Promise<void>;
	onError: (message: string | null) => void;
}) {
	const t = useT();
	const cwd = useSessionsStore((s) => s.cwd);
	const [installingId, setInstallingId] = useState<string | null>(null);

	const serverStateByName = useMemo(() => {
		const map = new Map<string, { installed: boolean; disabled: boolean }>();
		for (const server of mcp?.servers ?? []) {
			map.set(server.name, { installed: true, disabled: server.disabled });
		}
		return map;
	}, [mcp]);

	const handleInstallPreset = async (preset: McpPreset) => {
		setInstallingId(preset.id);
		onError(null);
		try {
			await getPi().addMcpPreset(preset.id);
			await onRefresh();
		} catch (reason) {
			onError(reason instanceof Error ? reason.message : String(reason));
		} finally {
			setInstallingId(null);
		}
	};

	return (
		<div className="space-y-5">
			<section
				className="overflow-hidden rounded-2xl border border-border bg-surface shadow-soft"
				data-testid="mcp-servers"
			>
				<div className="flex flex-wrap items-start justify-between gap-3 px-5 py-4">
					<div className="min-w-0">
						<h2 className="text-[14px] font-semibold text-ink">{t("skillsConnections.mcpCardTitle")}</h2>
						<p className="mt-1 text-[12px] text-ink-dim">{t("skillsConnections.mcpCardHint")}</p>
					</div>
					<div className="flex flex-wrap items-center gap-2">
						<button
							type="button"
							className="inline-flex items-center gap-1 rounded-lg border border-border px-3 py-2 text-[12px] text-ink-2 transition-colors hover:bg-hover"
							onClick={() => void getPi().openMcpConfig(cwd ?? undefined)}
						>
							<GearIcon size={13} />
							{t("skillsConnections.mcpOpenConfig")}
						</button>
						<button
							type="button"
							className="inline-flex items-center gap-1 rounded-lg border border-border px-3 py-2 text-[12px] text-ink-2 transition-colors hover:bg-hover"
							onClick={() => void onRefresh()}
							disabled={loading}
						>
							<RefreshIcon size={13} className={loading ? "animate-spin" : ""} />
							{t("skillsConnections.checkAll")}
						</button>
						<button
							type="button"
							className="rounded-lg bg-ink px-3 py-2 text-[12px] font-medium text-on-ink transition-opacity hover:opacity-90"
							onClick={() => onOpenDrawer("mcp")}
						>
							{t("skillsConnections.mcpManage")}
						</button>
					</div>
				</div>
				<div className="divide-y divide-border border-t border-border">
					{rows.map((row) => (
						<CapabilityListRow
							key={row.id}
							row={row}
							mcp={mcp}
							pendingMcp={pendingMcp}
							toggleMcp={onToggleMcp}
							openSettings={onOpenDrawer}
							t={t}
						/>
					))}
					{!loading && rows.length === 0 ? (
						<p className="px-5 py-8 text-center text-xs text-ink-faint">{t("skillsConnections.noMcp")}</p>
					) : null}
				</div>
			</section>
			<McpReferenceCatalogCard
				serverStateByName={serverStateByName}
				installingId={installingId}
				onInstall={(item) => void handleInstallPreset(item)}
			/>
		</div>
	);
}
