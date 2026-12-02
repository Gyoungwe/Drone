import { create } from "zustand";

/** V2 侧栏的本地偏好：项目排序、项目显示名、从列表移除的项目、账户区称呼。只存本机，不改磁盘上的文件夹。 */
export type ProjectSort = "recent" | "name" | "count";

export interface SidebarPrefs {
	sort: ProjectSort;
	/** 项目显示名（cwd → 名字）；只改侧栏上的称呼，不重命名文件夹 */
	aliases: Record<string, string>;
	/** 从列表移除的项目（cwd → 移除时间）；之后该目录有新会话活动时自动重新出现 */
	hidden: Record<string, number>;
	/** 账户区显示的称呼（本机设置，没有账号体系）；空 = 未设置 */
	nickname: string;
}

const KEY = "drone.v2.sidebar";
const SORTS: readonly ProjectSort[] = ["recent", "name", "count"];
export const DEFAULT_SIDEBAR_PREFS: SidebarPrefs = { sort: "recent", aliases: {}, hidden: {}, nickname: "" };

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
		sort: SORTS.includes(record.sort as ProjectSort) ? (record.sort as ProjectSort) : "recent",
		aliases: stringRecord(record.aliases, (v): v is string => typeof v === "string" && v.trim() !== ""),
		hidden: stringRecord(record.hidden, (v): v is number => typeof v === "number" && Number.isFinite(v)),
		nickname: typeof record.nickname === "string" ? record.nickname.trim().slice(0, 40) : "",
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
	setNickname: (name: string) => void;
}

export const useSidebarPrefs = create<SidebarPrefsStore>((set, get) => {
	const save = (next: Partial<SidebarPrefs>) => {
		set(next);
		const { sort, aliases, hidden, nickname } = get();
		try {
			localStorage.setItem(KEY, JSON.stringify({ sort, aliases, hidden, nickname }));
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
		setNickname: (name) => save({ nickname: name.trim().slice(0, 40) }),
	};
});
