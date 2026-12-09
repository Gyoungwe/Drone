import {
	PROJECT_BOT_IDS_MAX,
	PROJECT_DESCRIPTION_MAX,
	PROJECT_GOAL_MAX,
	PROJECT_ITEM_DONE_MEANS_MAX,
	PROJECT_ITEM_NOTES_MAX,
	PROJECT_ITEM_TITLE_MAX,
	PROJECT_ITEMS_MAX,
	PROJECT_STAGE_MAX,
	type ProjectItemStatus,
	type ProjectMeta,
	type ProjectMetaPatch,
	type ProjectSpaceItem,
} from "@drone/shared";
import { useEffect } from "react";
import { create } from "zustand";
import { getPi } from "../../api";
import { initDailyDir, isDailyCwd } from "../../lib/daily";
import { readStorageString, removeStorageItem, writeStorageJson } from "../../lib/storage";

/**
 * 课题元数据（简介、阶段、默认主机、常用 Bot）的读写适配层：对外只有 `useProjectMeta(cwd)` 与 `setProjectMeta(cwd, patch)`。
 * 数据在后端 `projectSpace.getProjectMeta / setProjectMeta`（项目 `.pi/project-space.json`）；这里只做按项目的读缓存。
 * T742 时期存过本机（localStorage `drone.v2.projects` 的 meta），`migrateLocalProjectMeta()` 一次性迁到后端，
 * 成功一项删一项、失败的留着下次再迁。归档是项目空间自己的本机偏好（只在列表里收起），仍存本机。
 */
export type { ProjectMeta };
export { PROJECT_DESCRIPTION_MAX, PROJECT_GOAL_MAX, PROJECT_ITEMS_MAX, PROJECT_STAGE_MAX };

const HOST_ID = /^[A-Za-z0-9._:-]{1,128}$/u;
const BOT_ID = /^[a-z0-9][a-z0-9-]{0,63}$/u;
const ITEM_ID = /^[A-Za-z0-9_-]{1,64}$/u;
const ITEM_STATUSES = new Set<ProjectItemStatus>(["todo", "in_progress", "done"]);

interface ProjectSpacePrefs {
	/** 旧版本机元数据（待迁移） */
	meta: Record<string, ProjectMeta>;
	/** 归档的课题（cwd → 归档时间）：只在项目空间的进行中列表里收起，不动任何文件，也不动项目名册 */
	archived: Record<string, number>;
}

const KEY = "drone.v2.projects";
const EMPTY: ProjectSpacePrefs = { meta: {}, archived: {} };
const EMPTY_META: ProjectMeta = {};

/** 去首尾空白后 1–max 字；stage 另要求单行（换行与控制字符折成空格） */
function text(v: unknown, max: number, singleLine = false): string | undefined {
	if (typeof v !== "string") return undefined;
	// biome-ignore lint/suspicious/noControlCharactersInRegex: 单行字段要把控制字符折掉
	const value = (singleLine ? v.replaceAll(/[\u0000-\u001f\u007f]+/gu, " ") : v).trim().slice(0, max).trim();
	return value || undefined;
}

function botIdsOf(v: unknown): string[] {
	if (!Array.isArray(v)) return [];
	const ids = v.filter((id): id is string => typeof id === "string" && BOT_ID.test(id));
	return [...new Set(ids)].slice(0, PROJECT_BOT_IDS_MAX);
}

function itemsOf(v: unknown): ProjectSpaceItem[] {
	if (!Array.isArray(v)) return [];
	const seen = new Set<string>();
	const out: ProjectSpaceItem[] = [];
	for (const raw of v) {
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
		const r = raw as Record<string, unknown>;
		const id = typeof r.id === "string" && ITEM_ID.test(r.id) ? r.id : undefined;
		const title = text(r.title, PROJECT_ITEM_TITLE_MAX);
		const status =
			typeof r.status === "string" && ITEM_STATUSES.has(r.status as ProjectItemStatus)
				? (r.status as ProjectItemStatus)
				: undefined;
		const updatedAt =
			typeof r.updatedAt === "number" && Number.isInteger(r.updatedAt) && r.updatedAt >= 0
				? r.updatedAt
				: undefined;
		if (!id || !title || !status || updatedAt === undefined || seen.has(id)) continue;
		seen.add(id);
		const doneMeans = text(r.doneMeans, PROJECT_ITEM_DONE_MEANS_MAX);
		const notes = text(r.notes, PROJECT_ITEM_NOTES_MAX);
		out.push({
			id,
			title,
			status,
			...(doneMeans ? { doneMeans } : {}),
			...(notes ? { notes } : {}),
			updatedAt,
		});
		if (out.length >= PROJECT_ITEMS_MAX) break;
	}
	return out;
}

function parseMeta(value: unknown): ProjectMeta {
	if (!value || typeof value !== "object" || Array.isArray(value)) return EMPTY_META;
	const r = value as Record<string, unknown>;
	const description = text(r.description, PROJECT_DESCRIPTION_MAX);
	const stage = text(r.stage, PROJECT_STAGE_MAX, true);
	const host = typeof r.defaultHost === "string" && HOST_ID.test(r.defaultHost) ? r.defaultHost : undefined;
	const botIds = botIdsOf(r.botIds);
	const goal = text(r.goal, PROJECT_GOAL_MAX);
	const items = itemsOf(r.items);
	return {
		...(description ? { description } : {}),
		...(stage ? { stage } : {}),
		...(host ? { defaultHost: host } : {}),
		...(botIds.length ? { botIds } : {}),
		...(goal ? { goal } : {}),
		...(items.length ? { items } : {}),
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

function loadLocal(): ProjectSpacePrefs {
	return parseProjectSpacePrefs(readStorageString(KEY));
}

/** 两项都空就删键；存储不可用时只在本次运行生效 */
function saveLocal(prefs: ProjectSpacePrefs): void {
	if (!Object.keys(prefs.meta).length && !Object.keys(prefs.archived).length) removeStorageItem(KEY);
	else writeStorageJson(KEY, prefs);
}

interface ProjectSpaceStore {
	/** 后端读到的元数据缓存（cwd → 元数据） */
	meta: Record<string, ProjectMeta>;
	/** 正在向后端读的项目（多处同时挂载只读一次） */
	pending: Record<string, true>;
	archived: Record<string, number>;
	migration: "idle" | "running" | "done";
}

export const useProjectSpaceStore = create<ProjectSpaceStore>(() => ({
	meta: {},
	pending: {},
	archived: loadLocal().archived,
	migration: "idle",
}));

const remember = (cwd: string, meta: ProjectMeta) =>
	useProjectSpaceStore.setState((s) => ({ meta: { ...s.meta, [cwd]: meta } }));

/** 读一次后端（日常空间不存课题元数据，不读）；读失败记日志、不缓存，下次挂载再读 */
async function loadMeta(cwd: string): Promise<void> {
	const state = useProjectSpaceStore.getState();
	if (isDailyCwd(cwd) || cwd in state.meta || state.pending[cwd]) return;
	useProjectSpaceStore.setState((s) => ({ pending: { ...s.pending, [cwd]: true } }));
	try {
		remember(cwd, await getPi().getProjectMeta(cwd));
	} catch (error) {
		console.warn("课题元数据读取失败", cwd, error);
	} finally {
		useProjectSpaceStore.setState((s) => {
			const { [cwd]: _done, ...pending } = s.pending;
			return { pending };
		});
	}
}

/** 读：某课题的元数据（没有记录 = 空对象，引用稳定） */
export function useProjectMeta(cwd: string | null): ProjectMeta {
	useEffect(() => {
		if (cwd) void loadMeta(cwd);
	}, [cwd]);
	return useProjectSpaceStore((s) => (cwd ? s.meta[cwd] : undefined) ?? EMPTY_META);
}

/** 写：交给后端（空字符串 / 空数组 = 清掉该字段），回读结果进缓存；失败照常抛出，由调用方提示 */
export async function setProjectMeta(cwd: string, patch: ProjectMetaPatch): Promise<ProjectMeta> {
	const saved = await getPi().setProjectMeta(cwd, patch);
	remember(cwd, saved);
	return saved;
}

/** 旧数据只补后端还没有的字段，不覆盖后端已有的值 */
function missingFields(local: ProjectMeta, remote: ProjectMeta): ProjectMetaPatch {
	return Object.fromEntries(Object.entries(local).filter(([key]) => !(key in remote)));
}

/**
 * 一次性把本机旧元数据迁到后端：逐项写入，成功的从本机删掉，失败的（未信任、未登记、主机已不在名册…）留着下次启动再迁。
 * 日常空间后端不收课题元数据，旧记录直接丢掉。
 */
export async function migrateLocalProjectMeta(): Promise<void> {
	if (useProjectSpaceStore.getState().migration !== "idle") return;
	useProjectSpaceStore.setState({ migration: "running" });
	await initDailyDir();
	const left: Record<string, ProjectMeta> = {};
	const local = loadLocal().meta;
	for (const [cwd, meta] of Object.entries(local)) {
		if (isDailyCwd(cwd) || !Object.keys(meta).length) continue;
		try {
			const remote = await getPi().getProjectMeta(cwd);
			const patch = missingFields(meta, remote);
			remember(cwd, Object.keys(patch).length ? await getPi().setProjectMeta(cwd, patch) : remote);
		} catch (error) {
			console.warn("本机课题元数据迁移失败，保留下次再迁", cwd, error);
			left[cwd] = meta;
		}
	}
	if (Object.keys(local).length) saveLocal({ meta: left, archived: loadLocal().archived });
	useProjectSpaceStore.setState({ migration: "done" });
}

export function useArchivedProjects(): Record<string, number> {
	return useProjectSpaceStore((s) => s.archived);
}

/** 归档 / 恢复：只改本机偏好（保留尚未迁走的旧元数据） */
export function setProjectArchived(cwd: string, archived: boolean): void {
	const next = { ...useProjectSpaceStore.getState().archived };
	if (archived) next[cwd] = Date.now();
	else delete next[cwd];
	useProjectSpaceStore.setState({ archived: next });
	saveLocal({ meta: loadLocal().meta, archived: next });
}

/** 项目目录迁移后同步迁移本机归档标记并清理旧/新路径的元数据读缓存，迫使重新回读。 */
export function migrateProjectLocalState(fromCwd: string, toCwd: string): void {
	if (!fromCwd || !toCwd || fromCwd === toCwd) return;
	const state = useProjectSpaceStore.getState();
	const archived = { ...state.archived };
	let archivedChanged = false;
	const fromArchived = archived[fromCwd];
	if (fromArchived !== undefined) {
		if (!(toCwd in archived)) archived[toCwd] = fromArchived;
		delete archived[fromCwd];
		archivedChanged = true;
	}
	const { [fromCwd]: _dropFrom, [toCwd]: _dropTo, ...meta } = state.meta;
	useProjectSpaceStore.setState({ meta, ...(archivedChanged ? { archived } : {}) });
	if (archivedChanged) saveLocal({ meta: loadLocal().meta, archived });
}
