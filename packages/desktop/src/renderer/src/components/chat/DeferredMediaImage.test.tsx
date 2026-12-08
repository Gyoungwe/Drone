// @vitest-environment jsdom
import { SESSION_MEDIA_PROTOCOL } from "@drone/shared";
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DeferredMediaImage, resetSharedMediaObserverForTest } from "./DeferredMediaImage";

function installMockIntersectionObserver() {
	let callback: IntersectionObserverCallback | null = null;
	let observed: Element[] = [];
	const disconnectSpy = vi.fn();
	class MockIntersectionObserver implements IntersectionObserver {
		readonly root = null;
		readonly rootMargin = "300px 0px";
		readonly thresholds = [0];
		constructor(cb: IntersectionObserverCallback) {
			callback = cb;
		}
		observe(el: Element) {
			observed.push(el);
		}
		unobserve(el: Element) {
			observed = observed.filter((item) => item !== el);
		}
		disconnect() {
			disconnectSpy();
		}
		takeRecords(): IntersectionObserverEntry[] {
			return [];
		}
	}
	globalThis.IntersectionObserver = MockIntersectionObserver;
	return {
		trigger: (entries: IntersectionObserverEntry[]) => callback?.(entries, {} as IntersectionObserver),
		getObserved: () => observed,
		disconnectSpy,
	};
}

describe("DeferredMediaImage", () => {
	const originalIO = globalThis.IntersectionObserver;
	let mockIO: ReturnType<typeof installMockIntersectionObserver>;

	beforeEach(() => {
		mockIO = installMockIntersectionObserver();
	});

	afterEach(() => {
		cleanup();
		resetSharedMediaObserverForTest();
		globalThis.IntersectionObserver = originalIO;
	});

	it("renders aspect-ratio placeholder off-screen and mounts async decoded drone-media img when near viewport", () => {
		const mediaId = `${"a".repeat(64)}.png`;
		render(
			<DeferredMediaImage
				image={{ data: "", mimeType: "image/png", mediaId, width: 1200, height: 800 }}
				alt="Volcano plot"
				className="max-h-36"
			/>,
		);

		const frame = screen.getByTestId("deferred-media-frame");
		expect(frame.style.aspectRatio).toBe("1200 / 800");
		const placeholder = screen.getByTestId("deferred-media-placeholder");
		expect(placeholder).toBeTruthy();
		expect(placeholder.style.width).toBe("1200px");
		expect(placeholder.style.aspectRatio).toBe("1200 / 800");
		expect(frame.querySelector("img")).toBeNull();
		expect(mockIO.getObserved()).toHaveLength(1);

		act(() => {
			mockIO.trigger([{ target: frame, isIntersecting: true } as unknown as IntersectionObserverEntry]);
		});

		const img = screen.getByRole("img", { name: "Volcano plot" });
		expect(img.getAttribute("src")).toBe(`${SESSION_MEDIA_PROTOCOL}://media/${mediaId}`);
		expect(img.getAttribute("decoding")).toBe("async");
		expect(img.getAttribute("loading")).toBe("lazy");
		expect(img.getAttribute("width")).toBe("1200");
		expect(img.getAttribute("height")).toBe("800");

		act(() => {
			mockIO.trigger([{ target: frame, isIntersecting: false } as unknown as IntersectionObserverEntry]);
		});
		expect(frame.querySelector("img")).toBeNull();
		expect(screen.getByTestId("deferred-media-placeholder")).toBeTruthy();
	});

	it("disconnects shared observer when all images unmount", () => {
		const { unmount } = render(
			<DeferredMediaImage image={{ data: "AQID", mimeType: "image/png" }} alt="Inline image" />,
		);
		expect(mockIO.getObserved()).toHaveLength(1);
		unmount();
		expect(mockIO.disconnectSpy).toHaveBeenCalledTimes(1);
	});
});
