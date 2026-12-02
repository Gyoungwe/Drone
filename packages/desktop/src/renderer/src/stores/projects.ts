import type { SessionMeta } from "@drone/shared";
import { create } from "zustand";
import { getPi } from "../api";
import { initDailyDir, isDailyCwd } from "../lib/daily";
import { useSessionsStore } from "./sessions";

const ADDED_KEY = "pi-desktop.projects";

function loadAddedProjects(): string[] {
	try {
		const raw = localStorage.getItem(ADDED_KEY);
		const parsed = raw ? (JSON.parse(raw) as unknown) : [];
		return Array.isArray(parsed) ? parsed.filter((p): p is string => typeof p === "string") : [];
	} catch {
		return [];
	}
}

export interface ProjectEntry {
	cwd: string;
	/** 目录名（展示用） */
	name: string;
	sessionCount: number;
	/** 该项目下会话的最后活动时间 */
	lastActive: number;
	/** 手动添加过的项目在 addedProjects 中的下标（添加时间序；未手动添加为 -1），排序用 */
	addedIndex: number;
}

export type ProjectSearchScope = "currentFirst" | "all";

interface ProjectsStore {
	/** 磁盘上的全部历史会话（跨项目） */
	allSessions: SessionMeta[];
	/** 手动添加过的项目目录（持久化 localStorage） */
	addedProjects: string[];
	selectedCwd: string | null;
	search: string;
	searchScope: ProjectSearchScope;
	loading: boolean;
	loaded: boolean;
	load: () => Promise<void>;
	select: (cwd: string | null) => void;
	setSearch: (search: string) => void;
	setSearchScope: (scope: ProjectSearchScope) => void;
	addProject: () => Promise<void>;
	/** 删除历史会话（含磁盘文件）；若该会话在顶栏打开中则一并关闭 */
	deleteSession: (session: SessionMeta) => Promise<void>;
	/** 删除整个项目：删除该项目下全部会话（含磁盘文件），并从已添加列表移除 */
	deleteProject: (cwd: string) => Promise<void>;
	/** 从历史会话打开并切回聊天视图；若已在顶栏打开则直接切换 */
	openSession: (session: SessionMeta) => Promise<void>;
}

export const useProjectsStore = create<ProjectsStore>((set, get) => ({
	allSessions: [],
	addedProjects: loadAddedProjects(),
	selectedCwd: null,
	search: "",
	searchScope: "currentFirst",
	loading: false,
	loaded: false,

	load: async () => {
		set({ loading: true });
		try {
			// 日常目录与全量会话并行取；目录进 lib/daily 模块缓存（isDailyCwd 同步判定供各组件用）
			const [allSessions] = await Promise.all([getPi().listAllSessions(), initDailyDir()]);
			set({ allSessions, loading: false, loaded: true });
			const { selectedCwd } = get();
			if (!selectedCwd) {
				const projects = deriveProjects(get());
				if (projects[0]) set({ selectedCwd: projects[0].cwd });
			}
		} catch {
			set({ loading: false, loaded: true });
		}
	},

	select: (cwd) => set({ selectedCwd: cwd, search: "" }),

	setSearch: (search) => set({ search }),
	setSearchScope: (searchScope) => set({ searchScope }),

	addProject: async () => {
		const cwd = await getPi().pickDirectory();
		if (!cwd) return;
		// 信任前置：添加项目即决策（未决弹窗，结果落 trust.json），之后建 draft/会话不再弹
		void getPi()
			.ensureProjectTrust(cwd)
			.catch(() => {});
		const added = get().addedProjects;
		if (!added.includes(cwd)) {
			const next = [...added, cwd];
			localStorage.setItem(ADDED_KEY, JSON.stringify(next));
			set({ addedProjects: next });
		}
		set({ selectedCwd: cwd });
	},

	deleteSession: async (session) => {
		await getPi().deleteSession(session.sessionId, session.sessionFile);
		const sessionsState = useSessionsStore.getState();
		if (sessionsState.sessions.some((s) => s.sessionId === session.sessionId)) {
			await sessionsState.closeSession(session.sessionId);
		}
		set((state) => ({
			allSessions: state.allSessions.filter((s) => s.sessionId !== session.sessionId),
		}));
	},

	deleteProject: async (cwd) => {
		// 内置日常空间不可删（侧栏本就不渲染删除钮，这里兜底防 IPC 重放等旁路）
		if (isDailyCwd(cwd)) return;
		const { allSessions } = get();
		for (const session of allSessions.filter((s) => s.cwd === cwd)) {
			await get().deleteSession(session);
		}
		const added = get().addedProjects.filter((p) => p !== cwd);
		localStorage.setItem(ADDED_KEY, JSON.stringify(added));
		set({ addedProjects: added });
		const { selectedCwd } = get();
		if (selectedCwd === cwd) {
			const projects = deriveProjects(get());
			set({ selectedCwd: projects[0]?.cwd ?? null, search: "" });
		}
	},

	openSession: async (session) => {
		const sessionsState = useSessionsStore.getState();
		if (sessionsState.sessions.some((s) => s.sessionId === session.sessionId)) {
			sessionsState.switchSession(session.sessionId);
			return;
		}
		await sessionsState.openFromHistory(session.sessionFile ?? "");
	},
}));

/** 项目列表 = 有历史会话的目录 ∪ 手动添加的目录（日常空间 cwd 除外，它在侧栏单独钉顶）；手动添加的按添加时间倒排（最新在前），未添加过的按最后活动排后 */
export function deriveProjects(state: Pick<ProjectsStore, "allSessions" | "addedProjects">): ProjectEntry[] {
	const byCwd = new Map<string, ProjectEntry>();
	for (const session of state.allSessions) {
		if (!session.cwd || isDailyCwd(session.cwd)) continue;
		const name = session.cwd.split("/").filter(Boolean).pop() ?? session.cwd;
		const modified = session.modifiedAt ?? session.createdAt;
		const existing = byCwd.get(session.cwd);
		if (existing) {
			existing.sessionCount += 1;
			existing.lastActive = Math.max(existing.lastActive, modified);
		} else {
			byCwd.set(session.cwd, {
				cwd: session.cwd,
				name,
				sessionCount: 1,
				lastActive: modified,
				addedIndex: -1,
			});
		}
	}
	for (const [idx, cwd] of state.addedProjects.entries()) {
		// 手动添加列表若混入日常目录（老版本/手改 localStorage）按未添加处理，不生成项目条目
		if (isDailyCwd(cwd)) continue;
		const existing = byCwd.get(cwd);
		if (existing) {
			existing.addedIndex = idx;
		} else {
			byCwd.set(cwd, {
				cwd,
				name: cwd.split("/").filter(Boolean).pop() ?? cwd,
				sessionCount: 0,
				lastActive: 0,
				addedIndex: idx,
			});
		}
	}
	return [...byCwd.values()].sort((a, b) => b.addedIndex - a.addedIndex || b.lastActive - a.lastActive);
}

function matchesSessionQuery(session: SessionMeta, query: string): boolean {
	if (!query) return true;
	const dir = session.cwd.split(/[\\/]/u).filter(Boolean).pop()?.toLowerCase() ?? "";
	return (
		(session.name ?? "").toLowerCase().includes(query) ||
		session.sessionId.toLowerCase().includes(query) ||
		dir.includes(query)
	);
}

/** 选中项目下按搜索过滤后的会话（按最后活动倒序） */
export function deriveSessions(
	state: Pick<ProjectsStore, "allSessions" | "selectedCwd" | "search">,
): SessionMeta[] {
	if (!state.selectedCwd) return [];
	const query = state.search.trim().toLowerCase();
	return state.allSessions
		.filter((s) => s.cwd === state.selectedCwd)
		.filter((s) => matchesSessionQuery(s, query))
		.sort((a, b) => (b.modifiedAt ?? b.createdAt) - (a.modifiedAt ?? a.createdAt));
}

/** #10 搜索结果分组：优先当前项目，搜不到或全局模式同时返回其他项目结果（两组分开展示） */
export function deriveSearchResults(
	state: Pick<ProjectsStore, "allSessions" | "selectedCwd" | "search" | "searchScope">,
): { current: SessionMeta[]; global: SessionMeta[]; usedGlobalFallback: boolean } {
	const query = state.search.trim().toLowerCase();
	const sortByRecent = (a: SessionMeta, b: SessionMeta) =>
		(b.modifiedAt ?? b.createdAt) - (a.modifiedAt ?? a.createdAt);
	const current = state.selectedCwd
		? state.allSessions
				.filter((s) => s.cwd === state.selectedCwd && matchesSessionQuery(s, query))
				.sort(sortByRecent)
		: [];
	if (!query) return { current, global: [], usedGlobalFallback: false };
	const global = state.allSessions
		.filter((s) => s.cwd !== state.selectedCwd && matchesSessionQuery(s, query))
		.sort(sortByRecent);
	if (state.searchScope === "all") {
		return { current, global, usedGlobalFallback: false };
	}
	return { current, global, usedGlobalFallback: current.length === 0 && global.length > 0 };
}
