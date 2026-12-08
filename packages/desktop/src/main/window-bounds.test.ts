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

describe("window-bounds — A4 multi-monitor safe restore & normal bounds persistence", () => {
	const tempDirs: string[] = [];
	const makeFile = () => {
		const dir = mkdtempSync(join(tmpdir(), "drone-window-bounds-"));
		tempDirs.push(dir);
		return join(dir, "window-state.json");
	};

	afterEach(() => {
		for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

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

	it("does not overwrite normal bounds when maximized/fullscreen/minimized and flushes on close", () => {
		const filePath = makeFile();
		const listeners = new Map<string, () => void>();
		let maximized = false;
		let bounds = { x: 80, y: 60, width: 1024, height: 700 };
		const fakeWin = {
			isMaximized: () => maximized,
			isFullScreen: () => false,
			isMinimized: () => false,
			getBounds: () => bounds,
			on: (event: string, listener: () => void) => {
				listeners.set(event, listener);
			},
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

	it("rejects corrupt or undersized JSON files cleanly", () => {
		const filePath = makeFile();
		writeFileSync(filePath, "{bad json", "utf8");
		expect(loadWindowBoundsSync(filePath)).toBeNull();
		expect(parseWindowBounds({ x: 0, y: 0, width: 200, height: 200 })).toBeNull();

		saveWindowBoundsSync({ x: 10, y: 20, width: 900, height: 600 }, filePath);
		expect(loadWindowBoundsSync(filePath)).toEqual({ x: 10, y: 20, width: 900, height: 600 });
	});
});
