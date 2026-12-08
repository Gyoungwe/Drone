import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("electron", () => ({
	app: { getPath: () => "" },
	screen: {
		getAllDisplays: () => [],
		getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1440, height: 900 } }),
	},
}));

import {
	attachWindowBoundsPersistence,
	isBoundsVisibleOnDisplays,
	loadWindowBoundsSync,
	parseWindowBounds,
	resolveRestoredWindowBounds,
	saveWindowBoundsSync,
} from "./window-bounds";

describe("window-bounds — A4 multi-monitor safe restore", () => {
	it("restores valid saved bounds on primary or secondary display", () => {
		const displays = [
			{ x: 0, y: 25, width: 1440, height: 875 },
			{ x: 1440, y: 0, width: 1920, height: 1080 },
		];
		const saved = { x: 1600, y: 120, width: 1100, height: 760, maximized: true };
		expect(isBoundsVisibleOnDisplays(saved, displays)).toBe(true);
		expect(resolveRestoredWindowBounds(saved, displays, { width: 1200, height: 800 })).toEqual({
			x: 1600,
			y: 120,
			width: 1100,
			height: 760,
			maximized: true,
		});
	});

	it("falls back to centered fallback size when external display is disconnected or titlebar is offscreen", () => {
		const primaryOnly = [{ x: 0, y: 25, width: 1440, height: 875 }];
		const unplugged = { x: 1600, y: 120, width: 1100, height: 760, maximized: false };
		expect(resolveRestoredWindowBounds(unplugged, primaryOnly, { width: 1200, height: 780 })).toEqual({
			width: 1200,
			height: 780,
			maximized: false,
		});

		const offTop = { x: 100, y: -120, width: 1000, height: 700 };
		expect(isBoundsVisibleOnDisplays(offTop, primaryOnly)).toBe(false);
	});

	it("handles negative-coordinate left external displays and falls back when unplugged", () => {
		const primary = { x: 0, y: 25, width: 1440, height: 875 };
		const withLeft = [{ x: -1920, y: 0, width: 1920, height: 1080 }, primary];
		const leftSaved = { x: -1600, y: 100, width: 1100, height: 760 };
		expect(isBoundsVisibleOnDisplays(leftSaved, withLeft)).toBe(true);
		expect(resolveRestoredWindowBounds(leftSaved, withLeft, { width: 1200, height: 780 })).toEqual({
			...leftSaved,
			maximized: false,
		});
		expect(resolveRestoredWindowBounds(leftSaved, [primary], { width: 1200, height: 780 })).toEqual({
			width: 1200,
			height: 780,
			maximized: false,
		});
	});
});

function makeTempBoundsHarness() {
	const tempDirs: string[] = [];
	return {
		makeFile: () => {
			const dir = mkdtempSync(join(tmpdir(), "drone-window-bounds-"));
			tempDirs.push(dir);
			return join(dir, "window-state.json");
		},
		cleanup: () => {
			for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
		},
	};
}

describe("window-bounds — A4 normal bounds persistence", () => {
	const harness = makeTempBoundsHarness();
	afterEach(() => harness.cleanup());

	it("persists first-launch maximize using getNormalBounds even without prior resize", () => {
		const filePath = harness.makeFile();
		const listeners = new Map<string, () => void>();
		let maximized = false;
		const fakeWin = {
			isMaximized: () => maximized,
			isFullScreen: () => false,
			isMinimized: () => false,
			getBounds: () => ({ x: 0, y: 25, width: 1440, height: 875 }),
			getNormalBounds: () => ({ x: 120, y: 80, width: 1100, height: 720 }),
			on: (event: string, listener: () => void) => listeners.set(event, listener),
		};

		attachWindowBoundsPersistence(fakeWin, null, filePath);
		maximized = true;
		listeners.get("maximize")?.();
		listeners.get("close")?.();

		expect(loadWindowBoundsSync(filePath)).toEqual({
			x: 120,
			y: 80,
			width: 1100,
			height: 720,
			maximized: true,
		});
	});

	it("does not overwrite normal bounds when maximized/fullscreen/minimized and flushes on close", () => {
		const filePath = harness.makeFile();
		const listeners = new Map<string, () => void>();
		let maximized = false;
		let bounds = { x: 80, y: 60, width: 1024, height: 700 };
		const fakeWin = {
			isMaximized: () => maximized,
			isFullScreen: () => false,
			isMinimized: () => false,
			getBounds: () => bounds,
			on: (event: string, listener: () => void) => listeners.set(event, listener),
		};

		attachWindowBoundsPersistence(fakeWin, null, filePath);
		listeners.get("resize")?.();

		// Maximizing changes bounds to full screen, which must NOT overwrite normal bounds
		maximized = true;
		bounds = { x: 0, y: 25, width: 1440, height: 875 };
		listeners.get("maximize")?.();
		listeners.get("resize")?.();
		listeners.get("close")?.();

		expect(loadWindowBoundsSync(filePath)).toEqual({
			x: 80,
			y: 60,
			width: 1024,
			height: 700,
			maximized: true,
		});
	});
});

describe("window-bounds — A4 corruption safety", () => {
	const harness = makeTempBoundsHarness();
	afterEach(() => harness.cleanup());

	it("rejects corrupt or undersized JSON files cleanly", () => {
		const filePath = harness.makeFile();
		writeFileSync(filePath, "{bad json", "utf8");
		expect(loadWindowBoundsSync(filePath)).toBeNull();
		expect(parseWindowBounds({ x: 0, y: 0, width: 200, height: 200 })).toBeNull();

		saveWindowBoundsSync({ x: 10, y: 20, width: 900, height: 600 }, filePath);
		expect(loadWindowBoundsSync(filePath)).toEqual({ x: 10, y: 20, width: 900, height: 600 });
	});
});
