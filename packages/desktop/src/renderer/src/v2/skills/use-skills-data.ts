import type {
	InstitutionalStatus,
	KnowledgeVaultConfig,
	McpConfigSnapshot,
	McpStatus,
	PackageSourceRecord,
	SkillRepositoryRecord,
	ZoteroStatus,
} from "@drone/shared";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { getPi } from "../../api";
import { useBotsStore } from "../../stores/bots";
import { useCatalogStore } from "../../stores/catalog";
import { useSessionsStore } from "../../stores/sessions";
import { useSettingsStore } from "../../stores/settings";
import type { CapSources } from "./capability-items";

interface LiveState {
	repositories: SkillRepositoryRecord[];
	mcpConfig: McpConfigSnapshot | null;
	mcpStatus: McpStatus | null;
	zotero: ZoteroStatus | null;
	institutional: InstitutionalStatus | null;
	pluginSources: PackageSourceRecord[];
	knowledgeVault: KnowledgeVaultConfig | null;
}

const EMPTY: LiveState = {
	repositories: [],
	mcpConfig: null,
	mcpStatus: null,
	zotero: null,
	institutional: null,
	pluginSources: [],
	knowledgeVault: null,
};

const settled = <V>(result: PromiseSettledResult<V>, fallback: V): V =>
	result.status === "fulfilled" ? result.value : fallback;

/** 每一路单独读取：某个来源暂时读不到（如 Zotero 没开）不影响其余列表；首个失败原因作为页面提示。 */
async function readLive(cwd: string | null): Promise<{ next: LiveState; error: string | null }> {
	const pi = getPi();
	const at = cwd ?? undefined;
	const results = await Promise.allSettled([
		pi.listSkillRepositories(),
		pi.getMcpConfig(at),
		pi.getMcpStatus(at),
		pi.getZoteroStatus(),
		pi.getInstitutionalStatus(),
		pi.listPluginSources(),
		typeof pi.getKnowledgeVaultConfig === "function" ? pi.getKnowledgeVaultConfig() : Promise.resolve(null),
	] as const);
	const [repos, config, status, zotero, institutional, pluginSources, knowledgeVault] = results;
	const next: LiveState = {
		repositories: settled(repos, EMPTY.repositories),
		mcpConfig: settled(config, EMPTY.mcpConfig),
		mcpStatus: settled(status, EMPTY.mcpStatus),
		zotero: settled(zotero, EMPTY.zotero),
		institutional: settled(institutional, EMPTY.institutional),
		pluginSources: settled(pluginSources, EMPTY.pluginSources),
		knowledgeVault: settled(knowledgeVault, EMPTY.knowledgeVault),
	};
	const failed = [repos, config].find((r) => r.status === "rejected");
	const error =
		failed?.status === "rejected" ? String((failed.reason as Error)?.message ?? failed.reason) : null;
	return { next, error };
}

function useFocusAutoRefresh(refresh: () => Promise<void>) {
	useEffect(() => {
		if (typeof window === "undefined") return undefined;
		let lastAutoRefreshAt = 0;
		const triggerAutoRefresh = () => {
			const now = Date.now();
			if (now - lastAutoRefreshAt < 2_000) return;
			lastAutoRefreshAt = now;
			void refresh();
		};
		const onVisibilityChange = () => {
			if (document.visibilityState === "visible") triggerAutoRefresh();
		};
		window.addEventListener("focus", triggerAutoRefresh);
		document.addEventListener("visibilitychange", onVisibilityChange);
		return () => {
			window.removeEventListener("focus", triggerAutoRefresh);
			document.removeEventListener("visibilitychange", onVisibilityChange);
		};
	}, [refresh]);
}

function useMcpLiveSync(
	cwd: string | null,
	refresh: () => Promise<void>,
	knownMcpServersRef: React.RefObject<Set<string>>,
	setLive: React.Dispatch<React.SetStateAction<LiveState>>,
) {
	useEffect(() => {
		let cancelled = false;
		let configTimer: ReturnType<typeof setTimeout> | undefined;
		let configPending = false;
		let configQueued = false;

		const syncMcpConfig = () => {
			if (cancelled) return;
			if (configPending) {
				configQueued = true;
				return;
			}
			configPending = true;
			void getPi()
				.getMcpConfig(cwd ?? undefined)
				.then((mcpConfig) => {
					if (!cancelled) setLive((prev) => ({ ...prev, mcpConfig }));
				})
				.catch(() => undefined)
				.finally(() => {
					configPending = false;
					if (configQueued && !cancelled) {
						configQueued = false;
						syncMcpConfig();
					}
				});
		};

		void refresh();
		const unsubscribe = getPi().onMcpEvent((event) => {
			if (cwd !== null && event.cwd !== cwd) return;
			setLive((prev) => ({ ...prev, mcpStatus: event.status }));
			const hasNewServer = event.status.servers.some((s) => !knownMcpServersRef.current.has(s.name));
			if (!hasNewServer) return;
			if (configPending) {
				configQueued = true;
				return;
			}
			if (!configTimer) {
				configTimer = setTimeout(() => {
					configTimer = undefined;
					syncMcpConfig();
				}, 80);
			}
		});
		return () => {
			cancelled = true;
			if (configTimer !== undefined) clearTimeout(configTimer);
			unsubscribe();
		};
	}, [cwd, refresh, knownMcpServersRef, setLive]);
}

/**
 * 技能与连接页的数据：技能（设置 store）、技能源、MCP 配置与状态、连接器状态、已装插件（目录 store）与 bot 名册。
 * 都复用现有 store / 宿主调用，不另存一份。
 */
export function useSkillsData() {
	const cwd = useSessionsStore((s) => s.cwd);
	const skills = useSettingsStore((s) => s.skills);
	const configured = useCatalogStore((s) => s.configuredPackages);
	const [live, setLive] = useState<LiveState>(EMPTY);
	const [loading, setLoading] = useState(true);
	const [error, setError] = useState<string | null>(null);
	const knownMcpServersRef = useRef<Set<string>>(new Set());

	useEffect(() => {
		knownMcpServersRef.current = new Set((live.mcpConfig?.servers ?? []).map((s) => s.name));
	}, [live.mcpConfig]);

	const refresh = useCallback(async () => {
		setLoading(true);
		const livePromise = readLive(cwd).then((liveResult) => {
			setLive(liveResult.next);
			setError(liveResult.error);
		});
		await Promise.all([
			useSettingsStore
				.getState()
				.refresh()
				.catch(() => undefined),
			useCatalogStore
				.getState()
				.refreshConfiguredPackages()
				.catch(() => undefined),
			useBotsStore
				.getState()
				.load(cwd)
				.catch(() => undefined),
			livePromise,
		]);
		setLoading(false);
	}, [cwd]);

	useFocusAutoRefresh(refresh);
	useMcpLiveSync(cwd, refresh, knownMcpServersRef, setLive);

	const sources = useMemo<CapSources>(() => ({ ...live, skills, configured }), [live, skills, configured]);
	return { cwd, sources, loading, error, refresh };
}
