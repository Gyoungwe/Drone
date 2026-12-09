import type { ChatRowOrProcess } from "@drone/shared";
import {
	type Dispatch,
	type RefObject,
	type SetStateAction,
	useCallback,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import {
	expandWindowForLoadOlder,
	expandWindowToIncludeRow,
	extractUserTurns,
	INITIAL_MOUNT_ROWS,
	LOAD_OLDER_TOP_THRESHOLD_PX,
	type MinimapTurn,
	sliceMountedRows,
} from "./message-window";

interface ScrollAnchorSnapshot {
	prevScrollHeight: number;
	prevScrollTop: number;
}

export interface UseMessageWindowOptions {
	sessionId: string | null;
	grouped: readonly ChatRowOrProcess[];
	scrollRef: RefObject<HTMLDivElement | null>;
	isFollowingRef?: RefObject<boolean>;
	onReleaseFollow: () => void;
	onSyncScrollRefs: (scrollTop: number, scrollHeight: number) => void;
}

interface WindowCompensationParams {
	startIndex: number;
	totalRows: number;
	scrollRef: RefObject<HTMLDivElement | null>;
	pendingAnchorRef: RefObject<ScrollAnchorSnapshot | null>;
	pendingJumpKeyRef: RefObject<string | null>;
	loadingOlderRef: RefObject<boolean>;
	onSyncScrollRefs: (scrollTop: number, scrollHeight: number) => void;
}

interface WindowActionsParams extends WindowCompensationParams {
	hiddenCount: number;
	turnCount: number;
	isFollowingRef?: RefObject<boolean>;
	suppressAutoLoadUntilRef: RefObject<number>;
	setMountedCount: Dispatch<SetStateAction<number>>;
	setActiveTurnIndex: Dispatch<SetStateAction<number>>;
	onReleaseFollow: () => void;
}

function escapeSelectorAttr(value: string): string {
	if (typeof CSS !== "undefined" && typeof CSS.escape === "function") return CSS.escape(value);
	return value.replaceAll(/["\\]/g, "\\$&");
}

function scrollRowIntoView(scrollEl: HTMLDivElement, rowKey: string, smooth: boolean): boolean {
	const target = scrollEl.querySelector<HTMLElement>(`[data-chat-row-key="${escapeSelectorAttr(rowKey)}"]`);
	if (!target) return false;
	const scrollRect = scrollEl.getBoundingClientRect();
	const targetRect = target.getBoundingClientRect();
	const top = Math.max(0, scrollEl.scrollTop + (targetRect.top - scrollRect.top) - 16);
	scrollEl.scrollTo({ top, behavior: smooth ? "smooth" : "auto" });
	return true;
}

function resolveActiveTurnIndex(scrollEl: HTMLDivElement, fallback: number): number {
	const nodes = scrollEl.querySelectorAll<HTMLElement>("[data-chat-turn-index]");
	if (nodes.length === 0) return fallback;
	const containerTop = scrollEl.getBoundingClientRect().top + 48;
	let current = Number(nodes[0]?.dataset.chatTurnIndex ?? fallback);
	for (const node of nodes) {
		const idx = Number(node.dataset.chatTurnIndex);
		if (Number.isNaN(idx)) continue;
		if (node.getBoundingClientRect().top <= containerTop) current = idx;
		else break;
	}
	return current;
}

function buildTurnIndexMap(turns: readonly MinimapTurn[]): Map<string, number> {
	const map = new Map<string, number>();
	for (const turn of turns) map.set(turn.rowKey, turn.turnIndex);
	return map;
}

function useWindowScrollCompensation(p: WindowCompensationParams): void {
	const {
		startIndex,
		totalRows,
		scrollRef,
		pendingAnchorRef,
		pendingJumpKeyRef,
		loadingOlderRef,
		onSyncScrollRefs,
	} = p;
	// biome-ignore lint/correctness/useExhaustiveDependencies: startIndex 变化即代表顶部新挂载了一批历史行
	useLayoutEffect(() => {
		const scrollEl = scrollRef.current;
		loadingOlderRef.current = false;
		if (!scrollEl) {
			pendingAnchorRef.current = null;
			return;
		}
		if (pendingAnchorRef.current) {
			const { prevScrollHeight, prevScrollTop } = pendingAnchorRef.current;
			pendingAnchorRef.current = null;
			const delta = scrollEl.scrollHeight - prevScrollHeight;
			if (delta > 0) scrollEl.scrollTop = prevScrollTop + delta;
			onSyncScrollRefs(scrollEl.scrollTop, scrollEl.scrollHeight);
		}
		if (pendingJumpKeyRef.current) {
			const prefersReduced = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
			if (scrollRowIntoView(scrollEl, pendingJumpKeyRef.current, !prefersReduced)) {
				pendingJumpKeyRef.current = null;
				onSyncScrollRefs(scrollEl.scrollTop, scrollEl.scrollHeight);
			}
		}
	}, [startIndex, totalRows, scrollRef, onSyncScrollRefs]);
}

function useWindowActions(p: WindowActionsParams) {
	const loadOlder = useCallback(() => {
		if (p.hiddenCount <= 0 || p.loadingOlderRef.current) return;
		const el = p.scrollRef.current;
		if (el) p.pendingAnchorRef.current = { prevScrollHeight: el.scrollHeight, prevScrollTop: el.scrollTop };
		p.loadingOlderRef.current = true;
		p.onReleaseFollow();
		p.setMountedCount((curr) => expandWindowForLoadOlder(p.totalRows, curr));
	}, [
		p.hiddenCount,
		p.totalRows,
		p.scrollRef,
		p.pendingAnchorRef,
		p.loadingOlderRef,
		p.onReleaseFollow,
		p.setMountedCount,
	]);

	const handleWindowScroll = useCallback(() => {
		const el = p.scrollRef.current;
		if (!el) return;
		const jumpActive =
			p.pendingJumpKeyRef.current !== null || Date.now() < p.suppressAutoLoadUntilRef.current;
		const followingBottom = p.isFollowingRef?.current === true;
		if (!jumpActive && !followingBottom && p.hiddenCount > 0 && el.scrollTop < LOAD_OLDER_TOP_THRESHOLD_PX) {
			loadOlder();
		}
		if (p.turnCount >= 3) p.setActiveTurnIndex((prev) => resolveActiveTurnIndex(el, prev));
	}, [
		p.scrollRef,
		p.pendingJumpKeyRef,
		p.suppressAutoLoadUntilRef,
		p.isFollowingRef,
		p.hiddenCount,
		loadOlder,
		p.turnCount,
		p.setActiveTurnIndex,
	]);

	const jumpToTurn = useCallback(
		(turn: MinimapTurn) => {
			p.onReleaseFollow();
			p.setActiveTurnIndex(turn.turnIndex);
			p.suppressAutoLoadUntilRef.current = Date.now() + 600;
			if (turn.rowIndex < p.startIndex) {
				p.pendingJumpKeyRef.current = turn.rowKey;
				p.setMountedCount((curr) => expandWindowToIncludeRow(p.totalRows, curr, turn.rowIndex));
				return;
			}
			const el = p.scrollRef.current;
			if (!el) return;
			const prefersReduced = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
			scrollRowIntoView(el, turn.rowKey, !prefersReduced);
			p.onSyncScrollRefs(el.scrollTop, el.scrollHeight);
		},
		[
			p.totalRows,
			p.startIndex,
			p.scrollRef,
			p.pendingJumpKeyRef,
			p.suppressAutoLoadUntilRef,
			p.onReleaseFollow,
			p.onSyncScrollRefs,
			p.setMountedCount,
			p.setActiveTurnIndex,
		],
	);

	return { loadOlder, handleWindowScroll, jumpToTurn };
}

/**
 * 40 行挂载窗口 + 滚动锚点补偿 + Minimap 轮次追踪与跳轮拉起。
 */
export function useMessageWindow(options: UseMessageWindowOptions) {
	const { sessionId, grouped, scrollRef, isFollowingRef, onReleaseFollow, onSyncScrollRefs } = options;
	const [trackedSessionId, setTrackedSessionId] = useState(sessionId);
	const [mountedCount, setMountedCount] = useState(INITIAL_MOUNT_ROWS);
	const [activeTurnIndex, setActiveTurnIndex] = useState(0);
	const pendingAnchorRef = useRef<ScrollAnchorSnapshot | null>(null);
	const pendingJumpKeyRef = useRef<string | null>(null);
	const loadingOlderRef = useRef(false);
	const suppressAutoLoadUntilRef = useRef(0);

	// 切换会话时在渲染期即时重置窗口大小，避免首帧沿用旧会话的超大 mountedCount 闪挂全量 DOM
	if (trackedSessionId !== sessionId) {
		setTrackedSessionId(sessionId);
		setMountedCount(INITIAL_MOUNT_ROWS);
		setActiveTurnIndex(0);
	}
	const effectiveMountedCount = trackedSessionId === sessionId ? mountedCount : INITIAL_MOUNT_ROWS;

	// biome-ignore lint/correctness/useExhaustiveDependencies: sessionId 为刻意的重置触发器
	useEffect(() => {
		pendingAnchorRef.current = null;
		pendingJumpKeyRef.current = null;
		loadingOlderRef.current = false;
		suppressAutoLoadUntilRef.current = 0;
	}, [sessionId]);

	const turns = useMemo(() => extractUserTurns(grouped), [grouped]);
	const turnIndexByRowKey = useMemo(() => buildTurnIndexMap(turns), [turns]);
	const slice = useMemo(
		() => sliceMountedRows(grouped, effectiveMountedCount),
		[grouped, effectiveMountedCount],
	);

	useEffect(() => {
		setActiveTurnIndex((prev) => (turns.length === 0 ? 0 : Math.min(prev, turns.length - 1)));
	}, [turns.length]);

	const shared = {
		startIndex: slice.startIndex,
		totalRows: grouped.length,
		scrollRef,
		pendingAnchorRef,
		pendingJumpKeyRef,
		loadingOlderRef,
		onSyncScrollRefs,
	};
	useWindowScrollCompensation(shared);
	const actions = useWindowActions({
		...shared,
		hiddenCount: slice.hiddenCount,
		turnCount: turns.length,
		isFollowingRef,
		suppressAutoLoadUntilRef,
		setMountedCount,
		setActiveTurnIndex,
		onReleaseFollow,
	});

	return {
		visibleRows: slice.visibleRows,
		hiddenCount: slice.hiddenCount,
		turns,
		turnIndexByRowKey,
		activeTurnIndex,
		...actions,
	};
}
