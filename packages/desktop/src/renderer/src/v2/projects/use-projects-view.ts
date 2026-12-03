import type { MemoryEntries } from "@drone/shared";
import { useEffect, useMemo, useState } from "react";
import { create } from "zustand";
import { getPi } from "../../api";
import { useSidebarSessionsData } from "../../components/workbench/SidebarSessions";
import { useI18nStore, useT } from "../../i18n";
import { getDailyDirCached } from "../../lib/daily";
import { useBotsStore } from "../../stores/bots";
import { useProjectsStore } from "../../stores/projects";
import { useTranscriptStore } from "../../stores/transcript";
import { useSidebarPrefs } from "../sidebar-prefs";
import { arrangeProjectGroups } from "../sidebar-projects";
import { pickSelected, projectDeliveries, railGroups, withResidentDaily } from "./project-model";
import { useArchivedProjects } from "./use-project-meta";

interface ProjectsLoadStore {
	/** 最近一次读取失败的原因；null = 没有失败（或正在重读） */
	error: string | null;
	/** 重读全部会话：成功写回 useProjectsStore.allSessions，失败记下原因（不当成「没有会话」） */
	reload: () => Promise<void>;
}

/**
 * 项目空间自己的读取状态。旧 `useProjectsStore.load()` 失败时直接当成读完了（侧栏也靠这个行为），
 * 所以这里另读一次 `listAllSessions` 并把失败显示出来（只读，不弹窗）。
 */
export const useProjectsLoad = create<ProjectsLoadStore>((set) => ({
	error: null,
	reload: async () => {
		set({ error: null });
		try {
			const allSessions = await getPi().listAllSessions();
			useProjectsStore.setState({ allSessions, loaded: true });
		} catch (error) {
			set({ error: String((error as Error)?.message ?? error) });
		}
	},
}));

/**
 * 项目空间的骨架数据：与侧栏同一份项目分组（显示名 / 移除 / 排序按侧栏偏好），补上常驻的日常空间，
 * 按本机归档偏好分成左栏三组，并定出选中的项目。浏览只读：不弹窗、不写任何东西。
 */
export function useProjectsView() {
	const t = useT();
	const language = useI18nStore((s) => s.language);
	const { groups, liveOf } = useSidebarSessionsData();
	const sort = useSidebarPrefs((s) => s.sort);
	const aliases = useSidebarPrefs((s) => s.aliases);
	const hidden = useSidebarPrefs((s) => s.hidden);
	const archived = useArchivedProjects();
	const selectedCwd = useProjectsStore((s) => s.selectedCwd);
	const loaded = useProjectsStore((s) => s.loaded);
	const loadError = useProjectsLoad((s) => s.error);
	const dailyLabel = t("projects.daily");
	const all = useMemo(
		() =>
			withResidentDaily(
				arrangeProjectGroups(groups, { sort, aliases, hidden }, language === "zh" ? "zh-CN" : "en"),
				getDailyDirCached(),
				dailyLabel,
			),
		[groups, sort, aliases, hidden, language, dailyLabel],
	);
	const rail = useMemo(() => railGroups(all, archived), [all, archived]);
	const selected = pickSelected(all, rail, selectedCwd);
	useEffect(() => {
		void useProjectsLoad.getState().reload();
	}, []);
	return { all, rail, selected, liveOf, loaded, loadError, archived };
}

export interface ProjectMemoryState {
	entries: MemoryEntries | null;
	error: string | null;
}

/** 选中项目的两层记忆（宿主 `memoryEntries(cwd)`，只读；项目一变就重读） */
export function useProjectMemory(cwd: string | null): ProjectMemoryState {
	const [state, setState] = useState<ProjectMemoryState>({ entries: null, error: null });
	useEffect(() => {
		setState({ entries: null, error: null });
		if (!cwd) return;
		let live = true;
		getPi()
			.memoryEntries(cwd)
			.then(
				(entries) => live && setState({ entries, error: null }),
				(error: unknown) =>
					live && setState({ entries: null, error: String((error as Error)?.message ?? error) }),
			);
		return () => {
			live = false;
		};
	}, [cwd]);
	return state;
}

/** 本次已加载进会话记录的、属于这个项目的会话里的交付文件 */
export function useProjectDeliveries(sessionIds: readonly string[]) {
	const bySession = useTranscriptStore((s) => s.bySession);
	const key = sessionIds.join("|");
	// biome-ignore lint/correctness/useExhaustiveDependencies: key 是 sessionIds 的内容指纹
	return useMemo(() => projectDeliveries(bySession, sessionIds), [bySession, key]);
}

/** 名册（全局 + 本项目带的）：常用 Bot 与日程计数用；只读 */
export function useProjectBots(cwd: string | null) {
	const rows = useBotsStore((s) => s.rows);
	useEffect(() => {
		void useBotsStore.getState().load(cwd);
	}, [cwd]);
	return rows;
}
