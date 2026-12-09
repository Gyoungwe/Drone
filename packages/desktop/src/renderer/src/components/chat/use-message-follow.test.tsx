// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { useRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useMessageFollow } from "./use-message-follow";

function setScrollMetrics(
	el: HTMLDivElement,
	metrics: { scrollTop: number; scrollHeight: number; clientHeight: number },
) {
	Object.defineProperty(el, "scrollTop", { value: metrics.scrollTop, writable: true, configurable: true });
	Object.defineProperty(el, "scrollHeight", { value: metrics.scrollHeight, configurable: true });
	Object.defineProperty(el, "clientHeight", { value: metrics.clientHeight, configurable: true });
}

function FollowHarness({
	activeSessionId = "s1",
	lastUserMessageId = "u1",
	agentActive,
	runEndedAt,
}: {
	activeSessionId?: string | null;
	lastUserMessageId?: string;
	agentActive: boolean;
	runEndedAt?: number;
}) {
	const scrollRef = useRef<HTMLDivElement>(null);
	const contentRef = useRef<HTMLDivElement>(null);
	const follow = useMessageFollow({
		activeSessionId,
		lastUserMessageId,
		agentActive,
		runEndedAt,
		scrollRef,
		contentRef,
	});
	return (
		<div
			ref={scrollRef}
			data-testid="scroller"
			data-following={String(follow.following)}
			onScroll={follow.handleScroll}
		>
			<div ref={contentRef} data-testid="content" />
		</div>
	);
}

const rafState: {
	queue: FrameRequestCallback[];
	origRaf?: typeof window.requestAnimationFrame;
	origCancelRaf?: typeof window.cancelAnimationFrame;
} = { queue: [] };

beforeEach(() => {
	vi.useFakeTimers();
	vi.setSystemTime(new Date("2026-12-10T01:00:00.000Z"));
	rafState.queue = [];
	rafState.origRaf = window.requestAnimationFrame;
	rafState.origCancelRaf = window.cancelAnimationFrame;
	window.requestAnimationFrame = vi.fn((cb: FrameRequestCallback) => {
		rafState.queue.push(cb);
		return rafState.queue.length;
	});
	window.cancelAnimationFrame = vi.fn();
	Element.prototype.scrollTo = vi.fn(function (this: HTMLElement, options?: ScrollToOptions | number) {
		if (typeof options === "object" && typeof options?.top === "number") {
			this.scrollTop = Math.max(0, options.top - this.clientHeight);
		}
	}) as typeof Element.prototype.scrollTo;
});

afterEach(() => {
	cleanup();
	if (rafState.origRaf) window.requestAnimationFrame = rafState.origRaf;
	if (rafState.origCancelRaf) window.cancelAnimationFrame = rafState.origCancelRaf;
	vi.useRealTimers();
});

describe("useMessageFollow: settle on run end", () => {
	it("keeps following across collapse-and-rebound when agent run ends and re-pins after two frames", () => {
		const { getByTestId, rerender } = render(<FollowHarness agentActive={true} />);
		const scroller = getByTestId("scroller") as HTMLDivElement;
		setScrollMetrics(scroller, { scrollTop: 4200, scrollHeight: 5000, clientHeight: 800 });
		fireEvent.scroll(scroller);
		expect(scroller.dataset.following).toBe("true");

		rerender(<FollowHarness agentActive={false} runEndedAt={1000} />);
		setScrollMetrics(scroller, { scrollTop: 2400, scrollHeight: 5100, clientHeight: 800 });
		fireEvent.scroll(scroller);
		expect(scroller.dataset.following).toBe("true");

		act(() => {
			rafState.queue.shift()?.(16);
		});
		act(() => {
			rafState.queue.shift()?.(32);
		});
		expect(scroller.scrollTop).toBe(4300);
		expect(scroller.dataset.following).toBe("true");
	});
});

describe("useMessageFollow: user scroll intent", () => {
	it("releases following immediately on upward user wheel gesture even during settle window", () => {
		const { getByTestId, rerender } = render(<FollowHarness agentActive={true} />);
		const scroller = getByTestId("scroller") as HTMLDivElement;
		setScrollMetrics(scroller, { scrollTop: 4200, scrollHeight: 5000, clientHeight: 800 });
		fireEvent.scroll(scroller);

		rerender(<FollowHarness agentActive={false} runEndedAt={1000} />);
		fireEvent.wheel(scroller, { deltaY: -120 });
		setScrollMetrics(scroller, { scrollTop: 3000, scrollHeight: 5000, clientHeight: 800 });
		fireEvent.scroll(scroller);
		expect(scroller.dataset.following).toBe("false");
	});

	it("releases following on upward scroll after suppress window expires and restores at bottom", () => {
		const { getByTestId } = render(<FollowHarness agentActive={false} />);
		const scroller = getByTestId("scroller") as HTMLDivElement;
		setScrollMetrics(scroller, { scrollTop: 1200, scrollHeight: 2000, clientHeight: 800 });
		fireEvent.scroll(scroller);
		vi.advanceTimersByTime(1000);

		setScrollMetrics(scroller, { scrollTop: 600, scrollHeight: 2000, clientHeight: 800 });
		fireEvent.scroll(scroller);
		expect(scroller.dataset.following).toBe("false");

		setScrollMetrics(scroller, { scrollTop: 1180, scrollHeight: 2000, clientHeight: 800 });
		fireEvent.scroll(scroller);
		expect(scroller.dataset.following).toBe("true");
	});
});
