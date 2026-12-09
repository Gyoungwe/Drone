// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	getSharedResizeObserverStats,
	observeResize,
	resetSharedResizeObserverForTest,
} from "./shared-resize-observer";

function makeResizeEntry(target: Element): ResizeObserverEntry {
	const rect = target.getBoundingClientRect();
	return {
		target,
		contentRect: rect,
		borderBoxSize: [],
		contentBoxSize: [],
		devicePixelContentBoxSize: [],
	};
}

describe("shared-resize-observer", () => {
	let instanceCount = 0;
	let roCallback: ResizeObserverCallback | null = null;
	const disconnectSpy = vi.fn();
	const unobserveSpy = vi.fn();
	const rafQueue: FrameRequestCallback[] = [];
	const originalRO = globalThis.ResizeObserver;
	const originalRAF = globalThis.requestAnimationFrame;
	const originalCAF = globalThis.cancelAnimationFrame;

	beforeEach(() => {
		instanceCount = 0;
		roCallback = null;
		disconnectSpy.mockClear();
		unobserveSpy.mockClear();
		rafQueue.length = 0;

		class MockResizeObserver implements ResizeObserver {
			constructor(cb: ResizeObserverCallback) {
				instanceCount += 1;
				roCallback = cb;
			}
			observe() {
				return undefined;
			}
			unobserve(target: Element) {
				unobserveSpy(target);
			}
			disconnect() {
				disconnectSpy();
			}
		}
		globalThis.ResizeObserver = MockResizeObserver;
		globalThis.requestAnimationFrame = (cb: FrameRequestCallback) => {
			rafQueue.push(cb);
			return rafQueue.length;
		};
		globalThis.cancelAnimationFrame = vi.fn();
	});

	afterEach(() => {
		resetSharedResizeObserverForTest();
		globalThis.ResizeObserver = originalRO;
		globalThis.requestAnimationFrame = originalRAF;
		globalThis.cancelAnimationFrame = originalCAF;
	});

	it("shares a single ResizeObserver across multiple elements and batches callbacks per animation frame", () => {
		const elA = document.createElement("div");
		const elB = document.createElement("div");
		const cbA = vi.fn();
		const cbB = vi.fn();

		const offA = observeResize(elA, cbA);
		const offB = observeResize(elB, cbB);

		expect(instanceCount).toBe(1);
		expect(getSharedResizeObserverStats()).toEqual({ observedElements: 2, hasActiveObserver: true });

		const fakeObserver: ResizeObserver = { observe: vi.fn(), unobserve: vi.fn(), disconnect: vi.fn() };
		roCallback?.([makeResizeEntry(elA)], fakeObserver);
		roCallback?.([makeResizeEntry(elA), makeResizeEntry(elB)], fakeObserver);
		expect(rafQueue).toHaveLength(1);
		expect(cbA).not.toHaveBeenCalled();

		const flush = rafQueue.shift();
		flush?.(16);
		expect(cbA).toHaveBeenCalledTimes(1);
		expect(cbB).toHaveBeenCalledTimes(1);

		offA();
		expect(unobserveSpy).toHaveBeenCalledWith(elA);
		expect(disconnectSpy).not.toHaveBeenCalled();

		offB();
		expect(unobserveSpy).toHaveBeenCalledWith(elB);
		expect(disconnectSpy).toHaveBeenCalledTimes(1);
		expect(getSharedResizeObserverStats()).toEqual({ observedElements: 0, hasActiveObserver: false });
	});
});

describe("shared-resize-observer resilience", () => {
	const originalRO = globalThis.ResizeObserver;
	const originalRAF = globalThis.requestAnimationFrame;

	afterEach(() => {
		resetSharedResizeObserverForTest();
		globalThis.ResizeObserver = originalRO;
		globalThis.requestAnimationFrame = originalRAF;
	});

	it("isolates throwing callbacks and degrades gracefully when ResizeObserver is unavailable", () => {
		const holder: { cb: ResizeObserverCallback | null } = { cb: null };
		const rafQueue: FrameRequestCallback[] = [];
		class MockRO implements ResizeObserver {
			constructor(cb: ResizeObserverCallback) {
				holder.cb = cb;
			}
			observe() {
				return undefined;
			}
			unobserve() {
				return undefined;
			}
			disconnect() {
				return undefined;
			}
		}
		globalThis.ResizeObserver = MockRO;
		globalThis.requestAnimationFrame = (cb: FrameRequestCallback) => {
			rafQueue.push(cb);
			return rafQueue.length;
		};
		const errSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
		const elA = document.createElement("div");
		const elB = document.createElement("div");
		const cbB = vi.fn();
		const offA = observeResize(elA, () => {
			throw new Error("boom");
		});
		const offB = observeResize(elB, cbB);
		const fakeObserver: ResizeObserver = { observe: vi.fn(), unobserve: vi.fn(), disconnect: vi.fn() };
		holder.cb?.([makeResizeEntry(elA), makeResizeEntry(elB)], fakeObserver);
		rafQueue.shift()?.(16);
		expect(cbB).toHaveBeenCalledTimes(1);
		expect(errSpy).toHaveBeenCalled();
		offA();
		offB();
		errSpy.mockRestore();

		// Unavailable ResizeObserver returns a safe no-op cleanup
		// @ts-expect-error testing non-RO environment
		globalThis.ResizeObserver = undefined;
		const offFallback = observeResize(elA, vi.fn());
		expect(() => offFallback()).not.toThrow();
	});
});
