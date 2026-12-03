import { create } from "zustand";

/**
 * 课题元数据（简介、阶段、默认主机、常用 Bot）的读写适配层：对外只有 `useProjectMeta(cwd)` 与 `setProjectMeta(cwd, patch)`。
 * 现在先存本机偏好（与 `sidebar-prefs` 同一套 localStorage 方式）；后端 `getProjectMeta / setProjectMeta`
 * （T743，存进项目 .pi/）合并后只改这个文件。归档是项目空间自己的本机偏好，不随元数据切走。
 */
export interface ProjectMeta {
	description?: string;
	stage?: string;
	/** 主机名册里的主机 id（字段名与 T743 `ProjectMeta.defaultHost` 一致） */
	defaultHost?: string;
	botIds?: string[];
}

/** 与 T743 后端同一套限制：超出的在这里就截掉 / 丢掉，切到后端后不会被拒 */
export const PROJECT_DESCRIPTION_MAX = 500;
export const PROJECT_STAGE_MAX = 32;
const PROJECT_BOT_IDS_MAX = 20;
const HOST_ID = /^[A-Za-z0-9._:-]{1,128}$/u;
const BOT_ID = /^[a-z0-9][a-z0-9-]{0,63}$/u;

interface ProjectSpacePrefs {
	meta: Record<string, ProjectMeta>;
	/** 归档的课题（cwd → 归档时间）：只在项目空间的进行中列表里收起，不动任何文件 */
	archived: Record<string, number>;
}

const KEY = "drone.v2.projects";
const EMPTY: ProjectSpacePrefs = { meta: {}, archived: {} };
const EMPTY_META: ProjectMeta = {};

/** 去首尾空白后 1–max 字；stage 另要求单行（换行与控制字符折成空格） */
function text(v: unknown, max: number, singleLine = false): string | undefined {
	if (typeof v !== "string") return undefined;
	// biome-ignore lint/suspicious/noControlCharactersInRegex: 单行字段要把控制字符折掉
	const value = (singleLine ? v.replace(/[\u0000-\u001f\u007f]+/gu, " ") : v).trim().slice(0, max).trim();
	return value || undefined;
}

function botIdsOf(v: unknown): string[] {
	if (!Array.isArray(v)) return [];
	const ids = v.filter((id): id is string => typeof id === "string" && BOT_ID.test(id));
	return [...new Set(ids)].slice(0, PROJECT_BOT_IDS_MAX);
}

function parseMeta(value: unknown): ProjectMeta {
	if (!value || typeof value !== "object" || Array.isArray(value)) return EMPTY_META;
	const r = value as Record<string, unknown>;
	const description = text(r.description, PROJECT_DESCRIPTION_MAX);
	const stage = text(r.stage, PROJECT_STAGE_MAX, true);
	const host = typeof r.defaultHost === "string" && HOST_ID.test(r.defaultHost) ? r.defaultHost : undefined;
	const botIds = botIdsOf(r.botIds);
	return {
		...(description ? { description } : {}),
		...(stage ? { stage } : {}),
		...(host ? { defaultHost: host } : {}),
		...(botIds.length ? { botIds } : {}),
	};
}

function record(value: unknown): Record<string, unknown> {
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {};
}

/** 信任边界：localStorage 可能被改坏或来自旧版本，逐字段校验，坏字段丢掉。 */
export function parseProjectSpacePrefs(raw: string | null): ProjectSpacePrefs {
	if (!raw) return EMPTY;
	let data: unknown;
	try {
		data = JSON.parse(raw);
	} catch {
		return EMPTY;
	}
	const r = record(data);
	const meta = Object.fromEntries(Object.entries(record(r.meta)).map(([cwd, m]) => [cwd, parseMeta(m)]));
	const archived = Object.fromEntries(
		Object.entries(record(r.archived)).filter(
			(entry): entry is [string, number] => typeof entry[1] === "number" && Number.isFinite(entry[1]),
		),
	);
	return { meta, archived };
}

function load(): ProjectSpacePrefs {
	try {
		return parseProjectSpacePrefs(localStorage.getItem(KEY));
	} catch {
		// localStorage 不可用：只在本次运行生效
		return EMPTY;
	}
}

interface ProjectSpaceStore extends ProjectSpacePrefs {
	save: (next: Partial<ProjectSpacePrefs>) => void;
}

const useProjectSpaceStore = create<ProjectSpaceStore>((set, get) => ({
	...load(),
	save: (next) => {
		set(next);
		const { meta, archived } = get();
		try {
			localStorage.setItem(KEY, JSON.stringify({ meta, archived }));
		} catch {
			// 存储不可用：只在本次运行生效
		}
	},
}));

/** 读：某课题的元数据（没有记录 = 空对象，引用稳定） */
export function useProjectMeta(cwd: string | null): ProjectMeta {
	return useProjectSpaceStore((s) => (cwd ? s.meta[cwd] : undefined) ?? EMPTY_META);
}

/** 写：合并 patch（空字符串 / 空数组 = 清掉该字段） */
export function setProjectMeta(cwd: string, patch: Partial<ProjectMeta>): void {
	const store = useProjectSpaceStore.getState();
	const merged = parseMeta({ ...store.meta[cwd], ...patch });
	store.save({ meta: { ...store.meta, [cwd]: merged } });
}

export function useArchivedProjects(): Record<string, number> {
	return useProjectSpaceStore((s) => s.archived);
}

export function setProjectArchived(cwd: string, archived: boolean): void {
	const store = useProjectSpaceStore.getState();
	const next = { ...store.archived };
	if (archived) next[cwd] = Date.now();
	else delete next[cwd];
	store.save({ archived: next });
}
