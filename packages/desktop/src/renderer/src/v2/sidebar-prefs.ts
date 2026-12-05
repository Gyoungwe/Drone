import { create } from "zustand";

/** V2 侧栏的本地偏好：项目排序、项目显示名、从列表移除的项目。只存本机，不改磁盘上的文件夹。 */
export type ProjectSort = "recent" | "name" | "count";

export interface SidebarPrefs {
	sort: ProjectSort;
	/** 项目显示名（cwd → 名字）；只改侧栏上的称呼，不重命名文件夹 */
	aliases: Record<string, string>;
	/** 从列表移除的项目（cwd → 移除时间）；之后该目录有新会话活动时自动重新出现 */
	hidden: Record<string, number>;
}

const KEY = "drone.v2.sidebar";
/** V2 左侧栏折叠状态键（迁移自旧键 drone.sidebar.collapsed，避免宽屏默认收起） */
export const SIDEBAR_COLLAPSE_KEY = "drone.v2.sidebar.collapsed";
/** 宽屏默认展开断点（px） */
export const SIDEBAR_WIDE_BREAKPOINT = 1100;
const SORTS: ReadonlySet<ProjectSort> = new Set(["recent", "name", "count"]);
export const DEFAULT_SIDEBAR_PREFS: SidebarPrefs = { sort: "recent", aliases: {}, hidden: {} };

/** 读取 V2 左侧栏初始折叠态：未显式写入时，>=1100px 默认展开，忽略旧键 drone.sidebar.collapsed=1。 */
export function readInitialSidebarCollapsed(viewportWidth?: number): boolean {
	try {
		const saved = typeof localStorage !== "undefined" ? localStorage.getItem(SIDEBAR_COLLAPSE_KEY) : null;
		if (saved === "1") return true;
		if (saved === "0") return false;
	} catch {
		// 存储不可用：按视口宽度回退
	}
	const width = viewportWidth ?? (typeof window !== "undefined" ? window.innerWidth : 0);
	return width > 0 && width < SIDEBAR_WIDE_BREAKPOINT;
}

export function writeSidebarCollapsed(collapsed: boolean): void {
	try {
		if (typeof localStorage !== "undefined") {
			localStorage.setItem(SIDEBAR_COLLAPSE_KEY, collapsed ? "1" : "0");
		}
	} catch {
		// 存储不可用：只在本次会话生效
	}
}

function stringRecord<V>(value: unknown, keep: (v: unknown) => v is V): Record<string, V> {
	if (!value || typeof value !== "object" || Array.isArray(value)) return {};
	return Object.fromEntries(Object.entries(value).filter((entry): entry is [string, V] => keep(entry[1])));
}

/** 信任边界：localStorage 内容可能被改坏或来自旧版本，逐字段校验，坏字段回到默认。 */
export function parseSidebarPrefs(raw: string | null): SidebarPrefs {
	if (!raw) return DEFAULT_SIDEBAR_PREFS;
	let data: unknown;
	try {
		data = JSON.parse(raw);
	} catch {
		return DEFAULT_SIDEBAR_PREFS;
	}
	if (!data || typeof data !== "object") return DEFAULT_SIDEBAR_PREFS;
	const record = data as Record<string, unknown>;
	return {
		sort: SORTS.has(record.sort as ProjectSort) ? (record.sort as ProjectSort) : "recent",
		aliases: stringRecord(record.aliases, (v): v is string => typeof v === "string" && v.trim() !== ""),
		hidden: stringRecord(record.hidden, (v): v is number => typeof v === "number" && Number.isFinite(v)),
	};
}

function load(): SidebarPrefs {
	try {
		return parseSidebarPrefs(localStorage.getItem(KEY));
	} catch {
		// localStorage 不可用（隐私模式等）：只在本次运行生效
		return DEFAULT_SIDEBAR_PREFS;
	}
}

interface SidebarPrefsStore extends SidebarPrefs {
	setSort: (sort: ProjectSort) => void;
	/** 空名字 = 恢复文件夹名 */
	setAlias: (cwd: string, name: string) => void;
	hide: (cwd: string) => void;
}

export const useSidebarPrefs = create<SidebarPrefsStore>((set, get) => {
	const save = (next: Partial<SidebarPrefs>) => {
		set(next);
		const { sort, aliases, hidden } = get();
		try {
			localStorage.setItem(KEY, JSON.stringify({ sort, aliases, hidden }));
		} catch {
			// 存储不可用：只在本次运行生效
		}
	};
	return {
		...load(),
		setSort: (sort) => save({ sort }),
		setAlias: (cwd, name) => {
			const aliases = { ...get().aliases };
			if (name.trim()) aliases[cwd] = name.trim();
			else delete aliases[cwd];
			save({ aliases });
		},
		hide: (cwd) => save({ hidden: { ...get().hidden, [cwd]: Date.now() } }),
	};
});
