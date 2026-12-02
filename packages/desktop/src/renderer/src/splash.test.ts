// @vitest-environment jsdom

import { afterEach, describe, expect, it } from "vitest";
import {
	isSplashEnabled,
	markSplashPlayed,
	SPLASH_DISABLED_KEY,
	SPLASH_SEEN_VERSION_KEY,
	setSplashEnabled,
	shouldPlaySplash,
	splashMode,
} from "./splash";

afterEach(() => {
	localStorage.clear();
	sessionStorage.clear();
});

describe("splash playback policy", () => {
	it("persists the appearance toggle and does not play when disabled", () => {
		expect(isSplashEnabled()).toBe(true);
		expect(shouldPlaySplash()).toBe(true);
		setSplashEnabled(false);
		expect(localStorage.getItem(SPLASH_DISABLED_KEY)).toBe("1");
		expect(shouldPlaySplash()).toBe(false);
		setSplashEnabled(true);
		expect(shouldPlaySplash()).toBe(true);
	});

	it("plays in full on first install and after a version update, fast otherwise", () => {
		expect(splashMode("0.33.4")).toBe("full");
		markSplashPlayed("0.33.4");
		expect(localStorage.getItem(SPLASH_SEEN_VERSION_KEY)).toBe("0.33.4");
		expect(splashMode("0.33.4")).toBe("fast");
		expect(splashMode("0.34.0")).toBe("full");
	});

	it("plays at most once per run (reloads do not replay)", () => {
		markSplashPlayed("0.33.4");
		expect(shouldPlaySplash()).toBe(false);
		sessionStorage.clear();
		expect(shouldPlaySplash()).toBe(true);
	});
});
