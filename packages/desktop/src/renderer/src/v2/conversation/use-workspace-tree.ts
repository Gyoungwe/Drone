import type { WorkspaceDirListing } from "@drone/shared";
import {
	type Dispatch,
	type MutableRefObject,
	type SetStateAction,
	useCallback,
	useEffect,
	useRef,
	useState,
} from "react";
import { getPi } from "../../api";

const AUTO_REFRESH_DEBOUNCE_MS = 300;

interface TreeData {
	readonly rootListing: WorkspaceDirListing | null;
	readonly childrenByPath: Readonly<Record<string, WorkspaceDirListing>>;
	readonly expanded: ReadonlySet<string>;
	readonly loadingPaths: ReadonlySet<string>;
	readonly rootLoading: boolean;
	readonly error: string | null;
}

export interface WorkspaceTreeState extends TreeData {
	readonly supported: boolean;
	readonly toggleDir: (relativePath: string) => void;
	readonly refresh: () => void;
}

function emptyData(rootLoading = false): TreeData {
	return {
		rootListing: null,
		childrenByPath: {},
		expanded: new Set(),
		loadingPaths: new Set(),
		rootLoading,
		error: null,
	};
}

function hasWorkspaceListApi(): boolean {
	try {
		return typeof getPi().listWorkspaceDir === "function";
	} catch {
		return false;
	}
}

function setToggle(prev: ReadonlySet<string>, key: string, include: boolean): ReadonlySet<string> {
	if (include ? prev.has(key) : !prev.has(key)) return prev;
	const next = new Set(prev);
	if (include) next.add(key);
	else next.delete(key);
	return next;
}

function dropKey<T>(prev: Readonly<Record<string, T>>, key: string): Record<string, T> {
	if (!(key in prev)) return { ...prev };
	const next = { ...prev };
	delete next[key];
	return next;
}

function useTreeAutoRefresh(
	cwd: string | null,
	refreshSignal: string | undefined,
	onRefresh: () => void,
): () => void {
	const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const lastSignalRef = useRef<string | undefined>(refreshSignal);
	const clearTimer = useCallback(() => {
		if (!timerRef.current) return;
		clearTimeout(timerRef.current);
		timerRef.current = null;
	}, []);
	const schedule = useCallback(() => {
		if (!cwd || !hasWorkspaceListApi()) return;
		clearTimer();
		timerRef.current = setTimeout(() => {
			timerRef.current = null;
			onRefresh();
		}, AUTO_REFRESH_DEBOUNCE_MS);
	}, [cwd, clearTimer, onRefresh]);

	useEffect(() => {
		if (lastSignalRef.current === refreshSignal) return;
		lastSignalRef.current = refreshSignal;
		schedule();
	}, [refreshSignal, schedule]);

	useEffect(() => {
		if (!cwd || !hasWorkspaceListApi()) return;
		window.addEventListener("focus", schedule);
		return () => {
			window.removeEventListener("focus", schedule);
			clearTimer();
		};
	}, [cwd, schedule, clearTimer]);

	return clearTimer;
}

function useDirFetcher(generationRef: MutableRefObject<number>, setData: Dispatch<SetStateAction<TreeData>>) {
	return useCallback(
		async (targetCwd: string, subPath: string | undefined, gen: number, silent: boolean) => {
			const pi = getPi();
			if (typeof pi.listWorkspaceDir !== "function") return;
			if (!silent) {
				setData((prev) =>
					subPath
						? { ...prev, loadingPaths: setToggle(prev.loadingPaths, subPath, true) }
						: { ...prev, rootLoading: true },
				);
			}
			try {
				const listing = await pi.listWorkspaceDir({ cwd: targetCwd, ...(subPath ? { subPath } : {}) });
				if (gen !== generationRef.current) return;
				setData((prev) =>
					subPath
						? { ...prev, childrenByPath: { ...prev.childrenByPath, [subPath]: listing } }
						: { ...prev, rootListing: listing, error: null },
				);
			} catch (err) {
				if (gen !== generationRef.current) return;
				const message = err instanceof Error ? err.message : String(err);
				setData((prev) =>
					subPath
						? {
								...prev,
								childrenByPath: dropKey(prev.childrenByPath, subPath),
								expanded: setToggle(prev.expanded, subPath, false),
							}
						: { ...prev, error: message },
				);
			} finally {
				if (gen === generationRef.current && !silent) {
					setData((prev) =>
						subPath
							? { ...prev, loadingPaths: setToggle(prev.loadingPaths, subPath, false) }
							: { ...prev, rootLoading: false },
					);
				}
			}
		},
		[generationRef, setData],
	);
}

/**
 * 懒加载真实工作目录文件树状态：按需加载根目录与展开子目录（不递归全扫，无 fs.watch），
 * 切 cwd 重置并防竞态，监听 refreshSignal 与窗口 focus 做 300ms 防抖静默刷新且保留展开态。
 */
export function useWorkspaceTree(cwd: string | null, refreshSignal?: string): WorkspaceTreeState {
	const supported = Boolean(cwd) && hasWorkspaceListApi();
	const [data, setData] = useState<TreeData>(() => emptyData());
	const generationRef = useRef(0);
	const expandedRef = useRef<ReadonlySet<string>>(data.expanded);
	expandedRef.current = data.expanded;
	const fetchDir = useDirFetcher(generationRef, setData);

	const refreshOpenDirs = useCallback(
		(silent: boolean) => {
			if (!cwd || !hasWorkspaceListApi()) return;
			const gen = generationRef.current;
			void fetchDir(cwd, undefined, gen, silent);
			for (const rel of expandedRef.current) void fetchDir(cwd, rel, gen, silent);
		},
		[cwd, fetchDir],
	);

	const silentRefresh = useCallback(() => refreshOpenDirs(true), [refreshOpenDirs]);
	const clearTimer = useTreeAutoRefresh(cwd, refreshSignal, silentRefresh);

	useEffect(() => {
		generationRef.current += 1;
		const gen = generationRef.current;
		clearTimer();
		setData(emptyData());
		if (cwd && hasWorkspaceListApi()) void fetchDir(cwd, undefined, gen, false);
		return () => {
			generationRef.current += 1;
			clearTimer();
		};
	}, [cwd, clearTimer, fetchDir]);

	const toggleDir = useCallback(
		(relativePath: string) => {
			if (!cwd || !hasWorkspaceListApi()) return;
			const willExpand = !expandedRef.current.has(relativePath);
			setData((prev) => ({ ...prev, expanded: setToggle(prev.expanded, relativePath, willExpand) }));
			if (willExpand) void fetchDir(cwd, relativePath, generationRef.current, false);
		},
		[cwd, fetchDir],
	);

	const refresh = useCallback(() => refreshOpenDirs(false), [refreshOpenDirs]);

	return { ...data, supported, toggleDir, refresh };
}
