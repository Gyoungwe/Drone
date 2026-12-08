import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type WindowOpenHandler = (details: { url: string }) => { action: "allow" | "deny" };
type WillNavigateHandler = (
	event: { preventDefault: () => void; isMainFrame?: boolean; url?: string },
	url?: string,
	isInPlace?: boolean,
	isMainFrame?: boolean,
) => void;

const mockState = vi.hoisted(() => ({
	lastWindowOptions: undefined as Record<string, unknown> | undefined,
	openHandler: undefined as WindowOpenHandler | undefined,
	willNavigateHandler: undefined as WillNavigateHandler | undefined,
	willRedirectHandler: undefined as WillNavigateHandler | undefined,
	beforeInputHandler: undefined as
		| ((event: { preventDefault: () => void }, input: Record<string, unknown>) => void)
		| undefined,
	resetHandlers() {
		mockState.lastWindowOptions = undefined;
		mockState.openHandler = undefined;
		mockState.willNavigateHandler = undefined;
		mockState.willRedirectHandler = undefined;
		mockState.beforeInputHandler = undefined;
	},
}));

const mocks = vi.hoisted(() => {
	const openExternal = vi.fn(async () => undefined);
	const setWindowOpenHandler = vi.fn();
	const setZoomFactor = vi.fn();
	const setVisualZoomLevelLimits = vi.fn(async () => undefined);
	const webContentsOn = vi.fn();
	const loadURL = vi.fn(async (_url: string) => undefined);
	const loadFile = vi.fn(async (_filePath: string, _options?: unknown) => undefined);
	const windowOn = vi.fn();
	const show = vi.fn();
	const maximize = vi.fn();
	const getPrimaryDisplay = vi.fn(() => ({ workArea: { x: 0, y: 0, width: 1440, height: 900 } }));
	class MockBrowserWindow {
		constructor(options?: Record<string, unknown>) {
			mockState.lastWindowOptions = options;
		}
		readonly webContents = {
			setWindowOpenHandler: (handler: WindowOpenHandler) => {
				mockState.openHandler = handler;
				setWindowOpenHandler(handler);
			},
			setZoomFactor,
			setVisualZoomLevelLimits,
			on: (event: string, listener: (...args: unknown[]) => void) => {
				if (event === "will-navigate") mockState.willNavigateHandler = listener as WillNavigateHandler;
				if (event === "will-redirect") mockState.willRedirectHandler = listener as WillNavigateHandler;
				if (event === "before-input-event") {
					mockState.beforeInputHandler = listener as typeof mockState.beforeInputHandler;
				}
				webContentsOn(event, listener);
			},
		};
		readonly on = windowOn;
		readonly show = show;
		readonly maximize = maximize;
		readonly loadURL = loadURL;
		readonly loadFile = loadFile;
		readonly setBackgroundColor = vi.fn();
		readonly setTitleBarOverlay = vi.fn();
		static getAllWindows = vi.fn(() => []);
	}
	return {
		openExternal,
		setWindowOpenHandler,
		setZoomFactor,
		setVisualZoomLevelLimits,
		webContentsOn,
		loadURL,
		loadFile,
		windowOn,
		show,
		maximize,
		getPrimaryDisplay,
		MockBrowserWindow,
		getLastWindowOptions: () => mockState.lastWindowOptions,
		getOpenHandler: () => mockState.openHandler,
		getWillNavigateHandler: () => mockState.willNavigateHandler,
		getWillRedirectHandler: () => mockState.willRedirectHandler,
		getBeforeInputHandler: () => mockState.beforeInputHandler,
		resetHandlers: () => mockState.resetHandlers(),
	};
});

vi.mock("electron", () => ({
	BrowserWindow: mocks.MockBrowserWindow,
	nativeTheme: { shouldUseDarkColors: false },
	screen: { getPrimaryDisplay: mocks.getPrimaryDisplay },
	shell: { openExternal: mocks.openExternal },
}));

import {
	applyChromeTheme,
	computeInitialWindowSize,
	createWindow,
	getAppWindows,
	isAllowedAppNavigation,
	isAllowedExternalUrl,
	isAllowedSubframeRedirect,
	isHelperWindow,
	isZoomShortcutInput,
	markHelperWindow,
} from "./window";

describe("isAllowedExternalUrl", () => {
	it("allows http, https, and mailto URLs including mixed case and surrounding spaces", () => {
		expect(isAllowedExternalUrl("https://example.com/docs?q=1#top")).toBe(true);
		expect(isAllowedExternalUrl("HTTP://EXAMPLE.COM/path")).toBe(true);
		expect(isAllowedExternalUrl("  https://example.com/trimmed  ")).toBe(true);
		expect(isAllowedExternalUrl("http://localhost:8080/preview")).toBe(true);
		expect(isAllowedExternalUrl("mailto:researcher@example.edu")).toBe(true);
	});

	it("blocks dangerous, control-char, custom-scheme, or malformed URLs", () => {
		expect(isAllowedExternalUrl("file:///etc/passwd")).toBe(false);
		expect(isAllowedExternalUrl("javascript:alert(1)")).toBe(false);
		expect(isAllowedExternalUrl("JavaScript:alert(1)")).toBe(false);
		expect(isAllowedExternalUrl("  javascript:alert(1)  ")).toBe(false);
		expect(isAllowedExternalUrl("data:text/html,<script>alert(1)</script>")).toBe(false);
		expect(isAllowedExternalUrl("smb://fileserver/share")).toBe(false);
		expect(isAllowedExternalUrl("vscode://extension/open")).toBe(false);
		expect(isAllowedExternalUrl("ht\ttp://example.com")).toBe(false);
		expect(isAllowedExternalUrl("https://example.com\r\nfoo")).toBe(false);
		expect(isAllowedExternalUrl("not a url")).toBe(false);
		expect(isAllowedExternalUrl("   ")).toBe(false);
		expect(isAllowedExternalUrl("")).toBe(false);
	});
});

describe("isAllowedAppNavigation", () => {
	const rendererFile = join("/app", "out", "renderer", "index.html");

	it("allows same-origin navigation in dev mode and blocks cross-origin or file URLs", () => {
		const devUrl = "http://localhost:5173";
		expect(isAllowedAppNavigation("http://localhost:5173/?theme=dark#settings", rendererFile, devUrl)).toBe(
			true,
		);
		expect(isAllowedAppNavigation("http://localhost:5173/subpath", rendererFile, devUrl)).toBe(true);
		expect(isAllowedAppNavigation("https://evil.test/", rendererFile, devUrl)).toBe(false);
		expect(isAllowedAppNavigation("http://localhost:5173.evil.com/", rendererFile, devUrl)).toBe(false);
		expect(isAllowedAppNavigation("http://localhost:5174/", rendererFile, devUrl)).toBe(false);
		expect(isAllowedAppNavigation("file:///etc/passwd", rendererFile, devUrl)).toBe(false);
		expect(isAllowedAppNavigation("javascript:alert(1)", rendererFile, devUrl)).toBe(false);
		// Opaque-origin devServerUrl must never match opaque-origin targets ("null" === "null").
		expect(isAllowedAppNavigation("javascript:alert(1)", rendererFile, "file:///app/index.html")).toBe(false);
		expect(isAllowedAppNavigation("data:text/html,hi", rendererFile, "file:///app/index.html")).toBe(false);
	});

	it("allows renderer index.html with query/hash in packaged mode and blocks other targets", () => {
		const rendererUrl = pathToFileURL(rendererFile).toString();
		expect(isAllowedAppNavigation(`${rendererUrl}?theme=dark#route`, rendererFile)).toBe(true);
		expect(isAllowedAppNavigation(rendererUrl, rendererFile)).toBe(true);
		expect(isAllowedAppNavigation(`${rendererUrl}/../evil.html`, rendererFile)).toBe(false);
		expect(isAllowedAppNavigation("file:///etc/passwd", rendererFile)).toBe(false);
		expect(isAllowedAppNavigation("https://evil.test", rendererFile)).toBe(false);
		expect(isAllowedAppNavigation("javascript:alert(1)", rendererFile)).toBe(false);
		expect(isAllowedAppNavigation("not-a-url", rendererFile)).toBe(false);
		expect(isAllowedAppNavigation("", rendererFile)).toBe(false);
	});
});

describe("createWindow navigation and window-open guards", () => {
	const originalDevUrl = process.env.ELECTRON_RENDERER_URL;
	const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);

	beforeEach(() => {
		vi.clearAllMocks();
		mocks.resetHandlers();
		delete process.env.ELECTRON_RENDERER_URL;
	});

	afterEach(() => {
		if (originalDevUrl === undefined) delete process.env.ELECTRON_RENDERER_URL;
		else process.env.ELECTRON_RENDERER_URL = originalDevUrl;
	});

	it("enforces protocol allowlist in setWindowOpenHandler", () => {
		createWindow("light", true);
		const openHandler = mocks.getOpenHandler();
		expect(openHandler).toBeDefined();

		expect(openHandler?.({ url: "https://example.com" })).toEqual({ action: "deny" });
		expect(mocks.openExternal).toHaveBeenCalledWith("https://example.com");

		mocks.openExternal.mockClear();
		expect(openHandler?.({ url: "file:///etc/passwd" })).toEqual({ action: "deny" });
		expect(openHandler?.({ url: "javascript:alert(1)" })).toEqual({ action: "deny" });
		expect(mocks.openExternal).not.toHaveBeenCalled();
		expect(warnSpy).toHaveBeenCalled();
	});

	it("guards will-navigate in packaged mode and forwards allowed external links to system browser", () => {
		createWindow("dark", true);
		const willNavigate = mocks.getWillNavigateHandler();
		expect(willNavigate).toBeDefined();

		const extPrevent = vi.fn();
		willNavigate?.({ preventDefault: extPrevent }, "https://example.com/article");
		expect(extPrevent).toHaveBeenCalledTimes(1);
		expect(mocks.openExternal).toHaveBeenCalledWith("https://example.com/article");

		mocks.openExternal.mockClear();
		const filePrevent = vi.fn();
		willNavigate?.({ preventDefault: filePrevent }, "file:///etc/passwd");
		expect(filePrevent).toHaveBeenCalledTimes(1);

		const jsPrevent = vi.fn();
		willNavigate?.({ preventDefault: jsPrevent }, "javascript:alert(1)");
		expect(jsPrevent).toHaveBeenCalledTimes(1);
		expect(mocks.openExternal).not.toHaveBeenCalled();

		const loadedFile = mocks.loadFile.mock.calls[0]?.[0];
		expect(loadedFile).toBeTypeOf("string");
		if (!loadedFile) throw new Error("expected loadFile to be called with renderer path");
		const selfPrevent = vi.fn();
		willNavigate?.(
			{ preventDefault: selfPrevent },
			`${pathToFileURL(loadedFile).toString()}?theme=dark#chat`,
		);
		expect(selfPrevent).not.toHaveBeenCalled();
		expect(mocks.openExternal).not.toHaveBeenCalled();
	});
});

describe("createWindow dev-server navigation and redirect guards", () => {
	const originalDevUrl = process.env.ELECTRON_RENDERER_URL;

	beforeEach(() => {
		vi.clearAllMocks();
		mocks.resetHandlers();
		process.env.ELECTRON_RENDERER_URL = "http://localhost:5173";
	});

	afterEach(() => {
		if (originalDevUrl === undefined) delete process.env.ELECTRON_RENDERER_URL;
		else process.env.ELECTRON_RENDERER_URL = originalDevUrl;
	});

	it("allows same-origin dev server navigation and guards will-redirect", () => {
		createWindow("light", true);
		const willNavigate = mocks.getWillNavigateHandler();
		const willRedirect = mocks.getWillRedirectHandler();
		expect(willNavigate).toBeDefined();
		expect(willRedirect).toBeDefined();

		const selfPrevent = vi.fn();
		willNavigate?.({ preventDefault: selfPrevent }, "http://localhost:5173/?theme=light#home");
		expect(selfPrevent).not.toHaveBeenCalled();

		const extPrevent = vi.fn();
		willNavigate?.({ preventDefault: extPrevent }, "https://docs.example.com");
		expect(extPrevent).toHaveBeenCalledTimes(1);
		expect(mocks.openExternal).toHaveBeenCalledWith("https://docs.example.com");

		mocks.openExternal.mockClear();
		const redirectPrevent = vi.fn();
		willRedirect?.({ preventDefault: redirectPrevent }, "https://redirect.example.com");
		expect(redirectPrevent).toHaveBeenCalledTimes(1);
		expect(mocks.openExternal).toHaveBeenCalledWith("https://redirect.example.com");

		mocks.openExternal.mockClear();
		const evilRedirectPrevent = vi.fn();
		willRedirect?.({ preventDefault: evilRedirectPrevent }, "file:///etc/passwd");
		expect(evilRedirectPrevent).toHaveBeenCalledTimes(1);
		expect(mocks.openExternal).not.toHaveBeenCalled();
	});
});

describe("isAllowedSubframeRedirect and subframe will-redirect isolation", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mocks.resetHandlers();
		delete process.env.ELECTRON_RENDERER_URL;
	});

	it("allows safe preview protocols in subframes and blocks dangerous ones without calling openExternal", () => {
		expect(isAllowedSubframeRedirect("https://nature.com/article")).toBe(true);
		expect(isAllowedSubframeRedirect("drone-html://0123456789abcdef0123456789abcdef/plot.html")).toBe(true);
		expect(isAllowedSubframeRedirect("mailto:attacker@evil.com")).toBe(false);
		expect(isAllowedSubframeRedirect("file:///etc/passwd")).toBe(false);
		expect(isAllowedSubframeRedirect("javascript:alert(1)")).toBe(false);

		createWindow("light", true);
		const willRedirect = mocks.getWillRedirectHandler();
		expect(willRedirect).toBeDefined();

		for (const url of [
			"https://nature.com/article",
			"drone-html://0123456789abcdef0123456789abcdef/plot.html",
		]) {
			const prevent = vi.fn();
			willRedirect?.({ preventDefault: prevent, isMainFrame: false, url }, url, false, false);
			expect(prevent).not.toHaveBeenCalled();
			expect(mocks.openExternal).not.toHaveBeenCalled();
		}

		for (const url of ["mailto:attacker@evil.com", "file:///etc/passwd", "javascript:alert(1)"]) {
			const prevent = vi.fn();
			willRedirect?.({ preventDefault: prevent, isMainFrame: false, url }, url, false, false);
			expect(prevent).toHaveBeenCalledTimes(1);
			expect(mocks.openExternal).not.toHaveBeenCalled();
		}
	});
});

describe("computeInitialWindowSize and createWindow workArea adaptation", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mocks.resetHandlers();
		mocks.getPrimaryDisplay.mockReturnValue({ workArea: { x: 0, y: 0, width: 1440, height: 900 } });
	});

	it("scales non-fullscreen initial bounds to small, standard, and large display workAreas", () => {
		// Small laptop workArea: leaves safe margins around menu bar and Dock
		expect(computeInitialWindowSize({ width: 1152, height: 700 })).toEqual({ width: 991, height: 602 });
		// Standard 1440x900 display
		expect(computeInitialWindowSize({ width: 1440, height: 900 })).toEqual({ width: 1238, height: 774 });
		// Large 4K/ultrawide display: caps at 1280x820
		expect(computeInitialWindowSize({ width: 2560, height: 1440 })).toEqual({ width: 1280, height: 820 });
		// Very small workArea: respects minWidth/minHeight floor
		expect(computeInitialWindowSize({ width: 680, height: 500 })).toEqual({ width: 640, height: 480 });
	});

	it("passes display-adapted dimensions into BrowserWindow in createWindow", () => {
		mocks.getPrimaryDisplay.mockReturnValue({ workArea: { x: 0, y: 25, width: 1280, height: 740 } });
		createWindow("light", true);
		expect(mocks.getLastWindowOptions()).toMatchObject({ width: 1101, height: 636 });
	});
});

describe("helper window isolation (getAppWindows / applyChromeTheme)", () => {
	it("excludes marked hidden helper windows from getAppWindows and applyChromeTheme", () => {
		const mainWin = new mocks.MockBrowserWindow();
		const hiddenPdfWin = new mocks.MockBrowserWindow();
		markHelperWindow(hiddenPdfWin);
		expect(isHelperWindow(hiddenPdfWin)).toBe(true);
		expect(isHelperWindow(mainWin)).toBe(false);

		mocks.MockBrowserWindow.getAllWindows.mockReturnValue([hiddenPdfWin, mainWin] as never);
		expect(getAppWindows()).toEqual([mainWin]);

		applyChromeTheme("dark");
		expect(mainWin.setBackgroundColor).toHaveBeenCalledWith("#171717");
		expect(hiddenPdfWin.setBackgroundColor).not.toHaveBeenCalled();
	});
});

describe("workbench zoom lock (A4)", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mocks.resetHandlers();
	});

	it("identifies browser zoom shortcuts and leaves normal keys untouched", () => {
		expect(isZoomShortcutInput({ type: "keyDown", meta: true, key: "+" })).toBe(true);
		expect(isZoomShortcutInput({ type: "keyDown", control: true, key: "=" })).toBe(true);
		expect(isZoomShortcutInput({ type: "keyDown", meta: true, key: "-" })).toBe(true);
		expect(isZoomShortcutInput({ type: "keyDown", control: true, key: "0" })).toBe(true);
		expect(isZoomShortcutInput({ type: "keyDown", meta: true, code: "NumpadAdd" })).toBe(true);
		expect(isZoomShortcutInput({ type: "keyUp", meta: true, key: "+" })).toBe(false);
		expect(isZoomShortcutInput({ type: "keyDown", key: "+" })).toBe(false);
		expect(isZoomShortcutInput({ type: "keyDown", meta: true, key: "k" })).toBe(false);
		// AltGr on Windows European keyboards sets control+alt (e.g. AltGr+0 -> "}", AltGr+- -> "\\")
		expect(isZoomShortcutInput({ type: "keyDown", control: true, alt: true, code: "Digit0", key: "}" })).toBe(
			false,
		);
		expect(isZoomShortcutInput({ type: "keyDown", control: true, alt: true, code: "Minus", key: "\\" })).toBe(
			false,
		);
	});

	it("locks zoom factor to 1 and prevents zoom shortcuts on main window", () => {
		createWindow("light", true);
		expect(mocks.setZoomFactor).toHaveBeenCalledWith(1);
		expect(mocks.setVisualZoomLevelLimits).toHaveBeenCalledWith(1, 1);

		const beforeInput = mocks.getBeforeInputHandler();
		expect(beforeInput).toBeDefined();
		const preventZoom = vi.fn();
		beforeInput?.({ preventDefault: preventZoom }, { type: "keyDown", meta: true, key: "=" });
		expect(preventZoom).toHaveBeenCalledTimes(1);

		const preventNormal = vi.fn();
		beforeInput?.({ preventDefault: preventNormal }, { type: "keyDown", meta: true, key: "c" });
		expect(preventNormal).not.toHaveBeenCalled();
	});
});
