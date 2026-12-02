// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest";
import {
	_resetSplashStateForTest,
	finishSplash,
	initSplash,
	isSplashEnabled,
	SPLASH_DISABLED_KEY,
	setSplashEnabled,
} from "./splash";

afterEach(() => {
	_resetSplashStateForTest();
	localStorage.clear();
	sessionStorage.clear();
	delete document.documentElement.dataset.appReady;
	document.getElementById("splash")?.remove();
	vi.useRealTimers();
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

		vi.advanceTimersByTime(260);
		expect(document.getElementById("splash")).toBeNull();
	});
});
