import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { app, screen } from "electron";

export interface DisplayRect {
	x: number;
	y: number;
	width: number;
	height: number;
}

export interface SavedWindowBounds {
	x: number;
	y: number;
	width: number;
	height: number;
	maximized?: boolean;
}

export interface ResolvedWindowBounds {
	x?: number;
	y?: number;
	width: number;
	height: number;
	maximized: boolean;
}

const MIN_WIDTH = 640;
const MIN_HEIGHT = 480;
const MIN_VISIBLE_WIDTH = 100;
const MIN_VISIBLE_HEIGHT = 60;
const SAVE_DEBOUNCE_MS = 250;

function defaultWindowStatePath(): string | null {
	try {
		const userData = app?.getPath?.("userData");
		return userData ? join(userData, "window-state.json") : null;
	} catch {
		return null;
	}
}

export function parseWindowBounds(raw: unknown): SavedWindowBounds | null {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
	const obj = raw as Record<string, unknown>;
	const { x, y, width, height, maximized } = obj;
	if (
		typeof x !== "number" ||
		typeof y !== "number" ||
		typeof width !== "number" ||
		typeof height !== "number" ||
		!Number.isFinite(x) ||
		!Number.isFinite(y) ||
		!Number.isFinite(width) ||
		!Number.isFinite(height) ||
		width < MIN_WIDTH ||
		height < MIN_HEIGHT
	) {
		return null;
	}
	return {
		x: Math.round(x),
		y: Math.round(y),
		width: Math.round(width),
		height: Math.round(height),
		...(typeof maximized === "boolean" ? { maximized } : {}),
	};
}

export function isBoundsVisibleOnDisplays(
	bounds: SavedWindowBounds,
	workAreas: readonly DisplayRect[],
): boolean {
	for (const area of workAreas) {
		const overlapW = Math.min(bounds.x + bounds.width, area.x + area.width) - Math.max(bounds.x, area.x);
		const overlapH = Math.min(bounds.y + bounds.height, area.y + area.height) - Math.max(bounds.y, area.y);
		const titlebarReachable =
			bounds.y >= area.y - 20 && bounds.y <= area.y + area.height - MIN_VISIBLE_HEIGHT;
		if (overlapW >= MIN_VISIBLE_WIDTH && overlapH >= MIN_VISIBLE_HEIGHT && titlebarReachable) {
			return true;
		}
	}
	return false;
}

export function resolveRestoredWindowBounds(
	saved: SavedWindowBounds | null,
	workAreas: readonly DisplayRect[],
	fallbackSize: { width: number; height: number },
): ResolvedWindowBounds {
	if (saved && workAreas.length > 0 && isBoundsVisibleOnDisplays(saved, workAreas)) {
		return {
			x: saved.x,
			y: saved.y,
			width: saved.width,
			height: saved.height,
			maximized: Boolean(saved.maximized),
		};
	}
	return { width: fallbackSize.width, height: fallbackSize.height, maximized: false };
}

export function getDisplayWorkAreas(): DisplayRect[] {
	const displays = screen?.getAllDisplays?.();
	if (Array.isArray(displays) && displays.length > 0) {
		return displays.map((d) => d.workArea);
	}
	const primary = screen?.getPrimaryDisplay?.()?.workArea;
	return primary ? [primary] : [];
}

export function loadWindowBoundsSync(filePath?: string): SavedWindowBounds | null {
	const target = filePath ?? defaultWindowStatePath();
	if (!target) return null;
	try {
		const raw = readFileSync(target, "utf8");
		return parseWindowBounds(JSON.parse(raw));
	} catch {
		return null;
	}
}

export function saveWindowBoundsSync(bounds: SavedWindowBounds, filePath?: string): void {
	const target = filePath ?? defaultWindowStatePath();
	if (!target) return;
	const tmp = `${target}.${process.pid}.tmp`;
	try {
		mkdirSync(dirname(target), { recursive: true });
		writeFileSync(tmp, JSON.stringify(bounds, null, 2), "utf8");
		renameSync(tmp, target);
	} catch (error: unknown) {
		try {
			rmSync(tmp, { force: true });
		} catch (cleanupError: unknown) {
			console.warn("[window-bounds] failed to remove temp state file:", cleanupError);
		}
		console.warn("[window-bounds] failed to save window state:", error);
	}
}

export interface WindowBoundsLike {
	isMaximized?: () => boolean;
	isFullScreen?: () => boolean;
	isMinimized?: () => boolean;
	getBounds?: () => { x: number; y: number; width: number; height: number };
	getNormalBounds?: () => { x: number; y: number; width: number; height: number };
	on(event: "resize" | "move" | "maximize" | "unmaximize" | "close", listener: () => void): unknown;
}

function isNormalWindowState(win: WindowBoundsLike): boolean {
	return (
		!(win.isMaximized?.() ?? false) && !(win.isFullScreen?.() ?? false) && !(win.isMinimized?.() ?? false)
	);
}

export function attachWindowBoundsPersistence(
	win: WindowBoundsLike,
	initialSaved: SavedWindowBounds | null,
	filePath?: string,
): () => void {
	let lastNormal: SavedWindowBounds | null = initialSaved ? { ...initialSaved } : null;
	let timer: ReturnType<typeof setTimeout> | null = null;

	const captureNormal = (maximized: boolean) => {
		const raw = win.getBounds?.();
		const parsed = raw ? parseWindowBounds({ ...raw, maximized }) : null;
		if (parsed) lastNormal = parsed;
	};
	const flush = () => {
		if (timer) {
			clearTimeout(timer);
			timer = null;
		}
		if (lastNormal) saveWindowBoundsSync(lastNormal, filePath);
	};
	const scheduleSave = () => {
		if (timer) clearTimeout(timer);
		timer = setTimeout(flush, SAVE_DEBOUNCE_MS);
	};
	const onResizeOrMove = () => {
		if (!isNormalWindowState(win)) return;
		captureNormal(false);
		scheduleSave();
	};

	win.on("resize", onResizeOrMove);
	win.on("move", onResizeOrMove);
	win.on("maximize", () => {
		if (lastNormal) {
			lastNormal = { ...lastNormal, maximized: true };
		} else {
			const raw = win.getNormalBounds?.() ?? (isNormalWindowState(win) ? win.getBounds?.() : undefined);
			const parsed = raw ? parseWindowBounds({ ...raw, maximized: true }) : null;
			if (parsed) lastNormal = parsed;
		}
		scheduleSave();
	});
	win.on("unmaximize", () => {
		if (isNormalWindowState(win)) captureNormal(false);
		else if (lastNormal) lastNormal = { ...lastNormal, maximized: false };
		scheduleSave();
	});
	win.on("close", () => {
		if (!lastNormal && isNormalWindowState(win)) captureNormal(false);
		flush();
	});

	return flush;
}
