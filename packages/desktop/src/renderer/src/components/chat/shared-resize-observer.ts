export type SharedResizeCallback = (entry: ResizeObserverEntry) => void;

interface SharedResizeState {
	observer: ResizeObserver | null;
	rafId: number | null;
}

const state: SharedResizeState = {
	observer: null,
	rafId: null,
};

const listeners = new Map<Element, Set<SharedResizeCallback>>();
const pendingEntries = new Map<Element, ResizeObserverEntry>();

function flushPending(): void {
	state.rafId = null;
	if (pendingEntries.size === 0) return;
	const batch = [...pendingEntries.entries()];
	pendingEntries.clear();
	for (const [target, entry] of batch) {
		const callbacks = listeners.get(target);
		if (!callbacks) continue;
		for (const callback of [...callbacks]) {
			try {
				callback(entry);
			} catch (error) {
				console.error("[shared-resize-observer] listener threw:", error);
			}
		}
	}
}

function scheduleFlush(): void {
	if (state.rafId !== null) return;
	if (typeof requestAnimationFrame === "function") {
		state.rafId = requestAnimationFrame(flushPending);
		return;
	}
	flushPending();
}

function ensureObserver(): ResizeObserver | null {
	if (state.observer) return state.observer;
	if (typeof ResizeObserver === "undefined") return null;
	state.observer = new ResizeObserver((entries) => {
		for (const entry of entries) {
			if (listeners.has(entry.target)) {
				pendingEntries.set(entry.target, entry);
			}
		}
		if (pendingEntries.size > 0) scheduleFlush();
	});
	return state.observer;
}

function disconnectIfIdle(): void {
	if (listeners.size > 0) return;
	if (state.rafId !== null && typeof cancelAnimationFrame === "function") {
		cancelAnimationFrame(state.rafId);
	}
	state.rafId = null;
	pendingEntries.clear();
	state.observer?.disconnect();
	state.observer = null;
}

/**
 * 订阅模块级唯一共享 ResizeObserver（惰性创建、同帧 rAF 合并派发、无监听者时自动断开），
 * 避免百轮会话里每张 ToolCallCard / StreamingMarquee 各自 new ResizeObserver 引发卡顿。
 */
export function observeResize(element: Element, callback: SharedResizeCallback): () => void {
	const observer = ensureObserver();
	if (!observer) return () => undefined;
	let set = listeners.get(element);
	if (!set) {
		set = new Set();
		listeners.set(element, set);
		observer.observe(element);
	}
	set.add(callback);

	return () => {
		const current = listeners.get(element);
		if (!current) return;
		current.delete(callback);
		if (current.size === 0) {
			listeners.delete(element);
			pendingEntries.delete(element);
			state.observer?.unobserve(element);
			disconnectIfIdle();
		}
	};
}

/** 测试/诊断统计：当前观察元素数与是否存在活跃观察器 */
export function getSharedResizeObserverStats(): { observedElements: number; hasActiveObserver: boolean } {
	return {
		observedElements: listeners.size,
		hasActiveObserver: state.observer !== null,
	};
}

/** 仅测试用：彻底清空共享观察器状态 */
export function resetSharedResizeObserverForTest(): void {
	if (state.rafId !== null && typeof cancelAnimationFrame === "function") {
		cancelAnimationFrame(state.rafId);
	}
	state.rafId = null;
	pendingEntries.clear();
	listeners.clear();
	state.observer?.disconnect();
	state.observer = null;
}
