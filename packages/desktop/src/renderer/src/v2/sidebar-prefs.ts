import { type KeyboardEvent, type PointerEvent, useCallback, useEffect, useRef, useState } from "react";
import { create } from "zustand";
import { readStorageString, writeStorageJson, writeStorageString } from "../lib/storage";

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
/** V2 左侧栏展开宽度键（px） */
export const SIDEBAR_WIDTH_KEY = "drone.v2.sidebar.width";
export const DEFAULT_SIDEBAR_WIDTH = 248;
export const MIN_SIDEBAR_WIDTH = 196;
export const MAX_SIDEBAR_WIDTH = 360;
/** 宽屏默认展开断点（px） */
export const SIDEBAR_WIDE_BREAKPOINT = 1100;
/** 窗口缩窄至此断点以下时自动折叠为 56px 图标轨（不改写用户宽屏偏好） */
export const SIDEBAR_AUTO_COLLAPSE_BREAKPOINT = 900;
const SORTS: ReadonlySet<ProjectSort> = new Set(["recent", "name", "count"]);
export const DEFAULT_SIDEBAR_PREFS: SidebarPrefs = { sort: "recent", aliases: {}, hidden: {} };

export function maxSidebarWidth(viewportWidth?: number): number {
	const vw = viewportWidth ?? (typeof window !== "undefined" ? window.innerWidth : 0);
	if (vw <= 0) return MAX_SIDEBAR_WIDTH;
	return Math.max(MIN_SIDEBAR_WIDTH, Math.min(MAX_SIDEBAR_WIDTH, Math.floor(vw * 0.3)));
}

export function clampSidebarWidth(width: number, viewportWidth?: number): number {
	if (!Number.isFinite(width)) return DEFAULT_SIDEBAR_WIDTH;
	return Math.round(Math.max(MIN_SIDEBAR_WIDTH, Math.min(width, maxSidebarWidth(viewportWidth))));
}

export function readInitialSidebarWidth(): number {
	const raw = readStorageString(SIDEBAR_WIDTH_KEY);
	if (raw !== null) {
		const parsed = Number(raw);
		if (Number.isFinite(parsed) && parsed > 0) return clampSidebarWidth(parsed);
	}
	return DEFAULT_SIDEBAR_WIDTH;
}

export function writeSidebarWidth(width: number): void {
	writeStorageString(SIDEBAR_WIDTH_KEY, String(clampSidebarWidth(width)));
}

function releaseCaptureSafely(el: HTMLDivElement | null, pointerId: number): void {
	if (el?.hasPointerCapture?.(pointerId)) el.releasePointerCapture?.(pointerId);
}

function useWindowResizeAndBlur(opts: {
	reclampOnWindowResize: boolean;
	dragging: boolean;
	clamp: (width: number) => number;
	preferredWidthRef: { current: number };
	setWidth: (fn: (cur: number) => number) => void;
	settleDrag: () => void;
}): void {
	const { reclampOnWindowResize, dragging, clamp, preferredWidthRef, setWidth, settleDrag } = opts;
	useEffect(() => {
		if (!reclampOnWindowResize || typeof window === "undefined") return undefined;
		const reclamp = () =>
			setWidth((cur) => {
				const next = clamp(preferredWidthRef.current);
				return cur === next ? cur : next;
			});
		if (!dragging) reclamp();
		window.addEventListener("resize", reclamp);
		return () => window.removeEventListener("resize", reclamp);
	}, [clamp, dragging, preferredWidthRef, reclampOnWindowResize, setWidth]);

	useEffect(() => {
		if (!dragging || typeof window === "undefined") return undefined;
		const onBlur = () => settleDrag();
		window.addEventListener("blur", onBlur);
		return () => window.removeEventListener("blur", onBlur);
	}, [dragging, settleDrag]);
}

function buildResizerProps(params: {
	sign: 1 | -1;
	width: number;
	defaultWidth: number;
	clamp: (width: number) => number;
	commit: (next: number) => void;
	settleDrag: (finalWidth?: number) => void;
	setDragging: (dragging: boolean) => void;
	setWidth: (next: number) => void;
	dragRef: { current: { pointerId: number; startX: number; startWidth: number } | null };
	latestWidthRef: { current: number };
	bindResizerRef: (node: HTMLDivElement | null) => void;
}) {
	const { sign, width, defaultWidth, clamp, commit, settleDrag, setDragging, setWidth, dragRef } = params;
	const finishDrag = (event: PointerEvent<HTMLDivElement>) => {
		const active = dragRef.current;
		if (!active || active.pointerId !== event.pointerId) return;
		settleDrag(active.startWidth + sign * (event.clientX - active.startX));
	};
	return {
		ref: params.bindResizerRef,
		onPointerDown: (event: PointerEvent<HTMLDivElement>) => {
			if (event.button !== 0) return;
			event.preventDefault();
			dragRef.current = { pointerId: event.pointerId, startX: event.clientX, startWidth: width };
			setDragging(true);
			event.currentTarget.setPointerCapture?.(event.pointerId);
		},
		onPointerMove: (event: PointerEvent<HTMLDivElement>) => {
			const active = dragRef.current;
			if (!active || active.pointerId !== event.pointerId) return;
			const next = clamp(active.startWidth + sign * (event.clientX - active.startX));
			params.latestWidthRef.current = next;
			setWidth(next);
		},
		onPointerUp: finishDrag,
		onPointerCancel: finishDrag,
		onLostPointerCapture: () => settleDrag(),
		onDoubleClick: () => commit(defaultWidth),
		onKeyDown: (event: KeyboardEvent<HTMLDivElement>) => {
			const delta = event.key === "ArrowRight" ? 16 * sign : event.key === "ArrowLeft" ? -16 * sign : 0;
			if (delta !== 0 || event.key === "Home") {
				event.preventDefault();
				commit(event.key === "Home" ? defaultWidth : width + delta);
			}
		},
	};
}

/** 通用水平拖拽调宽 Hook（Pointer Capture + 键盘方向键 + 双击恢复默认，左/右边栏共用） */
export function useHorizontalResize(opts: {
	direction: "left-edge" | "right-edge";
	defaultWidth: number;
	readInitial: () => number;
	clamp: (width: number) => number;
	persist: (width: number) => void;
	reclampOnWindowResize?: boolean;
}) {
	const { direction, defaultWidth, readInitial, clamp, persist, reclampOnWindowResize = false } = opts;
	const sign: 1 | -1 = direction === "left-edge" ? -1 : 1;
	const [width, setWidth] = useState<number>(() => readInitial());
	const [dragging, setDragging] = useState(false);
	const dragRef = useRef<{ pointerId: number; startX: number; startWidth: number } | null>(null);
	const latestWidthRef = useRef(width);
	const preferredWidthRef = useRef(width);
	const resizerElRef = useRef<HTMLDivElement | null>(null);
	latestWidthRef.current = width;

	const commit = useCallback(
		(next: number) => {
			const clamped = clamp(next);
			latestWidthRef.current = clamped;
			preferredWidthRef.current = clamped;
			setWidth(clamped);
			persist(clamped);
		},
		[clamp, persist],
	);

	const settleDrag = useCallback(
		(finalWidth?: number) => {
			const active = dragRef.current;
			if (!active) return;
			dragRef.current = null;
			setDragging(false);
			commit(finalWidth ?? latestWidthRef.current);
			releaseCaptureSafely(resizerElRef.current, active.pointerId);
		},
		[commit],
	);

	useWindowResizeAndBlur({
		reclampOnWindowResize,
		dragging,
		clamp,
		preferredWidthRef,
		setWidth,
		settleDrag,
	});

	const bindResizerRef = useCallback(
		(node: HTMLDivElement | null) => {
			if (!node && dragRef.current) settleDrag();
			resizerElRef.current = node;
		},
		[settleDrag],
	);

	return {
		width,
		dragging,
		resizerProps: buildResizerProps({
			sign,
			width,
			defaultWidth,
			clamp,
			commit,
			settleDrag,
			setDragging,
			setWidth,
			dragRef,
			latestWidthRef,
			bindResizerRef,
		}),
	};
}

/** 读取 V2 左侧栏初始折叠态：未显式写入时，>=1100px 默认展开，忽略旧键 drone.sidebar.collapsed=1。 */
export function readInitialSidebarCollapsed(viewportWidth?: number): boolean {
	const saved = readStorageString(SIDEBAR_COLLAPSE_KEY);
	if (saved === "1") return true;
	if (saved === "0") return false;
	const width = viewportWidth ?? (typeof window !== "undefined" ? window.innerWidth : 0);
	return width > 0 && width < SIDEBAR_WIDE_BREAKPOINT;
}

export function writeSidebarCollapsed(collapsed: boolean): void {
	writeStorageString(SIDEBAR_COLLAPSE_KEY, collapsed ? "1" : "0");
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
	return parseSidebarPrefs(readStorageString(KEY));
}

interface SidebarPrefsStore extends SidebarPrefs {
	setSort: (sort: ProjectSort) => void;
	/** 空名字 = 恢复文件夹名 */
	setAlias: (cwd: string, name: string) => void;
	hide: (cwd: string) => void;
	/** 项目目录迁移后把别名与隐藏标记迁往新路径。 */
	migrateProjectPath: (fromCwd: string, toCwd: string) => void;
}

export const useSidebarPrefs = create<SidebarPrefsStore>((set, get) => {
	const save = (next: Partial<SidebarPrefs>) => {
		set(next);
		const { sort, aliases, hidden } = get();
		writeStorageJson(KEY, { sort, aliases, hidden });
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
		migrateProjectPath: (fromCwd, toCwd) => {
			if (!fromCwd || !toCwd || fromCwd === toCwd) return;
			const aliases = { ...get().aliases };
			const hidden = { ...get().hidden };
			let changed = false;
			const fromAlias = aliases[fromCwd];
			if (fromAlias !== undefined) {
				if (!(toCwd in aliases)) aliases[toCwd] = fromAlias;
				delete aliases[fromCwd];
				changed = true;
			}
			const fromHidden = hidden[fromCwd];
			if (fromHidden !== undefined) {
				if (!(toCwd in hidden)) hidden[toCwd] = fromHidden;
				delete hidden[fromCwd];
				changed = true;
			}
			if (changed) save({ aliases, hidden });
		},
	};
});

/** 按 storageKey 读写内分栏宽度（ResizableRail 用）；存储不可用或值无效时回到默认宽度。 */
export function readRailWidth(key: string, fallback: number, clamp: (width: number) => number): number {
	const raw = readStorageString(key);
	const parsed = raw === null ? Number.NaN : Number(raw);
	if (Number.isFinite(parsed) && parsed > 0) return clamp(parsed);
	return clamp(fallback);
}

export function writeRailWidth(key: string, width: number): void {
	writeStorageString(key, String(width));
}
