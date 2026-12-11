import type { ProjectRosterState, SessionMeta } from "@drone/shared";
import { create } from "zustand";
import { getPi } from "../api";
import { initDailyDir, isDailyCwd } from "../lib/daily";
import { basenameOf, formatErrorMessage } from "../lib/format";
import { readStorageJson, removeStorageItem } from "../lib/storage";
import { useSessionsStore } from "./sessions";

/** 旧版把手动添加的项目存在 localStorage；启动时一次性导入后端名册，回读核对通过后删掉。 */
const LEGACY_KEY = "pi-desktop.projects";

function isUnknownArray(value: unknown): value is unknown[] {
	return Array.isArray(value);
}

/** 旧数据损坏时无可恢复，按空名册导入（导入后照常删掉）。 */
function readLegacyProjects(): string[] {
	return readStorageJson(LEGACY_KEY, isUnknownArray, []).filter((p): p is string => typeof p === "string");
}

/**
 * 后端项目名册（必要时先导入旧名册），回读带完成标记才删 localStorage。
 * 名册读不到或导入失败（名册损坏、磁盘满）时保留 localStorage 下次启动重试，这次合并旧数据显示，不丢项目、不拖垮会话列表。
 */
async function loadRoster(): Promise<string[]> {
	const pi = getPi();
	const legacy = readLegacyProjects();
	let roster: ProjectRosterState = { projects: [], legacyImported: false };
	try {
		roster = await pi.listProjects();
		if (!roster.legacyImported) roster = await pi.importLegacyProjects(legacy);
		if (!roster.legacyImported) throw new Error("project roster import was not recorded");
		removeStorageItem(LEGACY_KEY);
		return roster.projects;
	} catch (error) {
		console.error("项目名册读取或导入失败，保留旧名册下次启动重试", error);
		return [...new Set([...roster.projects, ...legacy])];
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

type ProjectSearchScope = "currentFirst" | "all";

interface ProjectsStore {
	/** 磁盘上的全部历史会话（跨项目） */
	allSessions: SessionMeta[];
	/** 手动添加过的项目目录（后端项目名册，realpath 后的根） */
	addedProjects: string[];
	selectedCwd: string | null;
	search: string;
	searchScope: ProjectSearchScope;
	loading: boolean;
	loaded: boolean;
	/** 最近一次项目空间重载失败的原因；null = 无错误 */
	loadError: string | null;
	load: () => Promise<void>;
	/** 项目空间只读重读全部会话：成功写回 allSessions，失败记入 loadError（不当成「没有会话」） */
	reload: () => Promise<void>;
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

type ProjectsSet = (
	partial: Partial<ProjectsStore> | ((state: ProjectsStore) => Partial<ProjectsStore>),
) => void;
type ProjectsGet = () => ProjectsStore;

async function reloadProjectSessions(set: ProjectsSet): Promise<void> {
	set({ loadError: null });
	try {
		const allSessions = await getPi().listAllSessions();
		set({ allSessions, loaded: true });
	} catch (error) {
		set({ loadError: formatErrorMessage(error) });
	}
}

async function loadProjectsAction(set: ProjectsSet, get: ProjectsGet): Promise<void> {
	set({ loading: true });
	try {
		const [allSessions, addedProjects] = await Promise.all([
			getPi().listAllSessions(),
			loadRoster(),
			initDailyDir(),
		]);
		set({ allSessions, addedProjects, loading: false, loaded: true });
		if (!get().selectedCwd) {
			const projects = deriveProjects(get());
			if (projects[0]) set({ selectedCwd: projects[0].cwd });
		}
	} catch {
		set({ loading: false, loaded: true });
	}
}

export const useProjectsStore = create<ProjectsStore>((set, get) => ({
	allSessions: [],
	addedProjects: [],
	selectedCwd: null,
	search: "",
	searchScope: "currentFirst",
	loading: false,
	loaded: false,
	loadError: null,

	reload: () => reloadProjectSessions(set),
	load: () => loadProjectsAction(set, get),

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
		const { root } = await getPi().addProject(cwd);
		const added = get().addedProjects;
		set({ addedProjects: added.includes(root) ? added : [...added, root], selectedCwd: root });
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
		await getPi().removeProject(cwd);
		set({ addedProjects: get().addedProjects.filter((p) => p !== cwd) });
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
		if (!session.cwd || isDailyCwd(session.cwd) || session.sessionKind === "subagent") continue;
		const name = basenameOf(session.cwd);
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
				name: basenameOf(cwd),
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
	const dir = session.cwd.split(/[\\/]/u).findLast(Boolean)?.toLowerCase() ?? "";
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
		.filter((s) => s.cwd === state.selectedCwd && s.sessionKind !== "subagent")
		.filter((s) => matchesSessionQuery(s, query))
		.sort((a, b) => (b.modifiedAt ?? b.createdAt) - (a.modifiedAt ?? a.createdAt));
}
