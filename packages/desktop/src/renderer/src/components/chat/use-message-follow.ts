import { type MouseEvent, type RefObject, useCallback, useEffect, useRef, useState } from "react";
import { observeResize } from "./shared-resize-observer";

/** 距底 ≤ 此值视为「在底部」，自动恢复跟随 */
export const BOTTOM_THRESHOLD = 48;
/** 程序性贴底后的抑制窗口（覆盖异步 scroll 事件与平滑滚动） */
export const PROGRAMMATIC_SCROLL_SUPPRESS_MS = 300;
/** 运行结束（ProcessBlock 自动折叠 + 最终回复渲染）期间的抑制窗口 */
export const SETTLE_COLLAPSE_SUPPRESS_MS = 600;

export interface UseMessageFollowOptions {
	activeSessionId: string | null;
	lastUserMessageId: string | undefined;
	agentActive: boolean;
	runEndedAt: number | undefined;
	scrollRef: RefObject<HTMLDivElement | null>;
	contentRef: RefObject<HTMLDivElement | null>;
}

/** 监听真实用户向上滚动手势（passive listener），立即打断程序性/折叠抑制窗口 */
function useUserScrollIntentListener(
	scrollRef: RefObject<HTMLDivElement | null>,
	onUserIntent: () => void,
): void {
	useEffect(() => {
		const el = scrollRef.current;
		if (!el) return;
		const onWheel = (e: WheelEvent) => {
			if (e.deltaY < 0) onUserIntent();
		};
		const onKeyDown = (e: KeyboardEvent) => {
			if (e.key === "ArrowUp" || e.key === "PageUp" || e.key === "Home") onUserIntent();
		};
		el.addEventListener("wheel", onWheel, { passive: true });
		el.addEventListener("touchstart", onUserIntent, { passive: true });
		el.addEventListener("pointerdown", onUserIntent, { passive: true });
		el.addEventListener("keydown", onKeyDown, { passive: true });
		return () => {
			el.removeEventListener("wheel", onWheel);
			el.removeEventListener("touchstart", onUserIntent);
			el.removeEventListener("pointerdown", onUserIntent);
			el.removeEventListener("keydown", onKeyDown);
		};
	}, [onUserIntent, scrollRef]);
}

interface FollowSyncParams extends UseMessageFollowOptions {
	followingRef: RefObject<boolean>;
	updateFollowing: (value: boolean) => void;
	pinToBottom: (behavior?: ScrollBehavior) => void;
	extendSuppressWindow: (durationMs: number) => void;
}

/** 尺寸变化、新消息、切会话及运行结束折叠稳定后的自动贴底副作用 */
function useFollowSyncEffects({
	activeSessionId,
	lastUserMessageId,
	agentActive,
	runEndedAt,
	scrollRef,
	contentRef,
	followingRef,
	updateFollowing,
	pinToBottom,
	extendSuppressWindow,
}: FollowSyncParams): void {
	const prevAgentActiveRef = useRef(agentActive);

	useEffect(() => {
		const scroll = scrollRef.current;
		const content = contentRef.current;
		if (!scroll || !content) return;
		const onResize = () => {
			if (followingRef.current) pinToBottom();
		};
		const unobserveContent = observeResize(content, onResize);
		const unobserveScroll = observeResize(scroll, onResize);
		return () => {
			unobserveContent();
			unobserveScroll();
		};
	}, [contentRef, followingRef, pinToBottom, scrollRef]);

	useEffect(() => {
		if (!lastUserMessageId) return;
		updateFollowing(true);
		pinToBottom();
	}, [lastUserMessageId, pinToBottom, updateFollowing]);

	// biome-ignore lint/correctness/useExhaustiveDependencies: activeSessionId 是刻意的重跑触发器
	useEffect(() => {
		updateFollowing(true);
		pinToBottom();
	}, [activeSessionId, pinToBottom, updateFollowing]);

	// 运行结束（agentActive: true → false 或 runEndedAt 落盘）：
	// ProcessBlock 自动折叠会先令高度骤缩再因最终回复 Markdown 渲染轻微反弹；
	// 开启折叠抑制窗口并在双帧布局稳定后重新贴底，确保视口停在最新回复处。
	useEffect(() => {
		const endedNow = prevAgentActiveRef.current && !agentActive;
		prevAgentActiveRef.current = agentActive;
		if (agentActive || (!endedNow && !runEndedAt) || !followingRef.current) return;
		extendSuppressWindow(SETTLE_COLLAPSE_SUPPRESS_MS);
		let frame2 = 0;
		const frame1 = requestAnimationFrame(() => {
			if (!followingRef.current) return;
			pinToBottom();
			frame2 = requestAnimationFrame(() => {
				if (followingRef.current) pinToBottom();
			});
		});
		return () => {
			cancelAnimationFrame(frame1);
			if (frame2) cancelAnimationFrame(frame2);
		};
	}, [agentActive, runEndedAt, extendSuppressWindow, followingRef, pinToBottom]);
}

/**
 * 消息流底部跟随控制：
 * - ResizeObserver 在跟随中即时贴底；
 * - 仅真实用户向上滚动/手势脱离跟随，回到底部恢复；
 * - 程序性贴底与运行结束折叠过渡期设置抑制窗口，防止 ProcessBlock 折叠 + 最终回复布局反弹误杀跟随；
 * - 任何真实用户向上交互（wheel/touch/pointer/keyboard）立即打断抑制窗口，不锁死用户滚动。
 */
export function useMessageFollow(options: UseMessageFollowOptions) {
	const { scrollRef } = options;
	const followingRef = useRef(true);
	const [following, setFollowing] = useState(true);
	const lastScrollTopRef = useRef(0);
	const lastScrollHeightRef = useRef(0);
	const suppressReleaseUntilRef = useRef(0);

	const updateFollowing = useCallback((value: boolean) => {
		followingRef.current = value;
		setFollowing(value);
	}, []);

	const extendSuppressWindow = useCallback((durationMs: number) => {
		const until = Date.now() + durationMs;
		if (until > suppressReleaseUntilRef.current) suppressReleaseUntilRef.current = until;
	}, []);

	const clearSuppressWindow = useCallback(() => {
		suppressReleaseUntilRef.current = 0;
	}, []);

	const syncScrollRefs = useCallback((scrollTop: number, scrollHeight: number) => {
		lastScrollTopRef.current = scrollTop;
		lastScrollHeightRef.current = scrollHeight;
	}, []);

	const pinToBottom = useCallback(
		(behavior: ScrollBehavior = "auto") => {
			const el = scrollRef.current;
			if (!el) return;
			extendSuppressWindow(PROGRAMMATIC_SCROLL_SUPPRESS_MS);
			el.scrollTo({ top: el.scrollHeight, behavior });
			lastScrollTopRef.current = el.scrollTop;
			lastScrollHeightRef.current = el.scrollHeight;
		},
		[extendSuppressWindow, scrollRef],
	);

	useUserScrollIntentListener(scrollRef, clearSuppressWindow);
	useFollowSyncEffects({
		...options,
		followingRef,
		updateFollowing,
		pinToBottom,
		extendSuppressWindow,
	});

	const handleScroll = useCallback(() => {
		const el = scrollRef.current;
		if (!el) return;
		const heightShrank = el.scrollHeight < lastScrollHeightRef.current;
		const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight <= BOTTOM_THRESHOLD;
		const suppressed = Date.now() < suppressReleaseUntilRef.current;
		if (atBottom) updateFollowing(true);
		else if (el.scrollTop < lastScrollTopRef.current && !heightShrank && !suppressed) {
			updateFollowing(false);
		}
		lastScrollTopRef.current = el.scrollTop;
		lastScrollHeightRef.current = el.scrollHeight;
	}, [scrollRef, updateFollowing]);

	const handleSummaryToggle = useCallback(
		(e: MouseEvent) => {
			if (e.target instanceof Element && e.target.closest("summary")) {
				clearSuppressWindow();
				updateFollowing(false);
			}
		},
		[clearSuppressWindow, updateFollowing],
	);

	return {
		following,
		followingRef,
		updateFollowing,
		pinToBottom,
		syncScrollRefs,
		handleScroll,
		handleSummaryToggle,
	};
}
