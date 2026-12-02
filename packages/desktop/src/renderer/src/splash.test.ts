// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest";
import {
	_resetSplashStateForTest,
	finishSplash,
	initSplash,
	isSplashEnabled,
	SPLASH_DISABLED_KEY,
	SPLASH_EXIT_MS,
	SPLASH_EXIT_MS_REDUCED,
	SPLASH_MAX_MS,
	setSplashEnabled,
} from "./splash";

afterEach(() => {
	_resetSplashStateForTest();
	localStorage.clear();
	sessionStorage.clear();
	delete document.documentElement.dataset.appReady;
	document.getElementById("splash")?.remove();
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

describe("lightweight splash control", () => {
	it("persists enabled/disabled preference and skips immediately when disabled", () => {
		expect(isSplashEnabled()).toBe(true);
		setSplashEnabled(false);
		expect(isSplashEnabled()).toBe(false);
		expect(localStorage.getItem(SPLASH_DISABLED_KEY)).toBe("1");

		const node = document.createElement("div");
		node.id = "splash";
		document.body.append(node);

		initSplash();
		expect(document.documentElement.dataset.appReady).toBe("true");
		expect(document.getElementById("splash")).toBeNull();
	});

	it("marks app ready immediately on finishSplash without artificial delay and removes DOM after fade", () => {
		vi.useFakeTimers();
		const node = document.createElement("div");
		node.id = "splash";
		document.body.append(node);

		initSplash();
		expect(document.documentElement.dataset.appReady).toBeUndefined();

		finishSplash();
		// Zero artificial MIN_DISPLAY_MS delay: ready flag is set synchronously
		expect(document.documentElement.dataset.appReady).toBe("true");
		expect(document.getElementById("splash")).not.toBeNull();

		vi.advanceTimersByTime(SPLASH_EXIT_MS);
		expect(document.getElementById("splash")).toBeNull();
	});

	it("finishes as soon as the app is ready, well before the total-duration cap", () => {
		vi.useFakeTimers();
		mountSplash();
		initSplash();

		vi.advanceTimersByTime(300);
		finishSplash();
		vi.advanceTimersByTime(SPLASH_EXIT_MS);
		expect(document.getElementById("splash")).toBeNull();
		expect(sessionStorage.getItem("pi-splash-played")).toBe("1");
	});

	it("caps total display at SPLASH_MAX_MS (≤1.2s) when the app is slow to become ready", () => {
		vi.useFakeTimers();
		mountSplash();
		initSplash();
		expect(SPLASH_MAX_MS).toBeLessThanOrEqual(1200);

		vi.advanceTimersByTime(SPLASH_MAX_MS - 1);
		expect(document.documentElement.dataset.appReady).toBeUndefined();
		vi.advanceTimersByTime(1);
		expect(document.documentElement.dataset.appReady).toBe("true");
		vi.advanceTimersByTime(SPLASH_EXIT_MS);
		expect(document.getElementById("splash")).toBeNull();
	});
});

describe("splash reduced motion and skipping", () => {
	it("uses the short static fade when the system prefers reduced motion", () => {
		vi.useFakeTimers();
		vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("reduce") }));
		mountSplash();
		initSplash();

		finishSplash();
		vi.advanceTimersByTime(SPLASH_EXIT_MS_REDUCED);
		expect(document.getElementById("splash")).toBeNull();
	});

	it("skips immediately on click", () => {
		vi.useFakeTimers();
		const node = mountSplash();
		initSplash();

		node.click();
		expect(document.documentElement.dataset.appReady).toBe("true");
		vi.advanceTimersByTime(SPLASH_EXIT_MS);
		expect(document.getElementById("splash")).toBeNull();
	});

	it("skips immediately on Escape but ignores other keys", () => {
		vi.useFakeTimers();
		mountSplash();
		initSplash();

		window.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" }));
		expect(document.documentElement.dataset.appReady).toBeUndefined();
		window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
		expect(document.documentElement.dataset.appReady).toBe("true");
		vi.advanceTimersByTime(SPLASH_EXIT_MS);
		expect(document.getElementById("splash")).toBeNull();
	});
});

function mountSplash(): HTMLDivElement {
	const node = document.createElement("div");
	node.id = "splash";
	document.body.append(node);
	return node;
}
