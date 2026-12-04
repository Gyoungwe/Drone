import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type WindowOpenHandler = (details: { url: string }) => { action: "allow" | "deny" };
type WillNavigateHandler = (event: { preventDefault: () => void }, url: string) => void;

const mocks = vi.hoisted(() => {
	const openExternal = vi.fn(async () => undefined);
	const setWindowOpenHandler = vi.fn();
	const webContentsOn = vi.fn();
	const loadURL = vi.fn(async (_url: string) => undefined);
	const loadFile = vi.fn(async (_filePath: string, _options?: unknown) => undefined);
	const windowOn = vi.fn();
	const show = vi.fn();
	let openHandler: WindowOpenHandler | undefined;
	let willNavigateHandler: WillNavigateHandler | undefined;

	class MockBrowserWindow {
		readonly webContents = {
			setWindowOpenHandler: (handler: WindowOpenHandler) => {
				openHandler = handler;
				setWindowOpenHandler(handler);
			},
			on: (event: string, listener: WillNavigateHandler) => {
				if (event === "will-navigate") willNavigateHandler = listener;
				webContentsOn(event, listener);
			},
		};
		readonly on = windowOn;
		readonly show = show;
		readonly loadURL = loadURL;
		readonly loadFile = loadFile;
		readonly setBackgroundColor = vi.fn();
		readonly setTitleBarOverlay = vi.fn();

		static getAllWindows = vi.fn(() => []);
	}

	return {
		openExternal,
		setWindowOpenHandler,
		webContentsOn,
		loadURL,
		loadFile,
		windowOn,
		show,
		MockBrowserWindow,
		getOpenHandler: () => openHandler,
		getWillNavigateHandler: () => willNavigateHandler,
		resetHandlers: () => {
			openHandler = undefined;
			willNavigateHandler = undefined;
		},
	};
});

vi.mock("electron", () => ({
	BrowserWindow: mocks.MockBrowserWindow,
	nativeTheme: { shouldUseDarkColors: false },
	shell: { openExternal: mocks.openExternal },
}));

import { createWindow, isAllowedAppNavigation, isAllowedExternalUrl } from "./window";

describe("isAllowedExternalUrl", () => {
	it("allows http, https, and mailto URLs", () => {
		expect(isAllowedExternalUrl("https://example.com/docs?q=1#top")).toBe(true);
		expect(isAllowedExternalUrl("http://localhost:8080/preview")).toBe(true);
		expect(isAllowedExternalUrl("mailto:researcher@example.edu")).toBe(true);
	});

	it("blocks dangerous or malformed URLs", () => {
		expect(isAllowedExternalUrl("file:///etc/passwd")).toBe(false);
		expect(isAllowedExternalUrl("javascript:alert(1)")).toBe(false);
		expect(isAllowedExternalUrl("data:text/html,<script>alert(1)</script>")).toBe(false);
		expect(isAllowedExternalUrl("smb://fileserver/share")).toBe(false);
		expect(isAllowedExternalUrl("not a url")).toBe(false);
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
		expect(isAllowedAppNavigation("http://localhost:5174/", rendererFile, devUrl)).toBe(false);
		expect(isAllowedAppNavigation("file:///etc/passwd", rendererFile, devUrl)).toBe(false);
		expect(isAllowedAppNavigation("javascript:alert(1)", rendererFile, devUrl)).toBe(false);
	});

	it("allows renderer index.html with query/hash in packaged mode and blocks other targets", () => {
		const rendererUrl = pathToFileURL(rendererFile).toString();
		expect(isAllowedAppNavigation(`${rendererUrl}?theme=dark#route`, rendererFile)).toBe(true);
		expect(isAllowedAppNavigation(rendererUrl, rendererFile)).toBe(true);
		expect(isAllowedAppNavigation("file:///etc/passwd", rendererFile)).toBe(false);
		expect(isAllowedAppNavigation("https://evil.test", rendererFile)).toBe(false);
		expect(isAllowedAppNavigation("javascript:alert(1)", rendererFile)).toBe(false);
		expect(isAllowedAppNavigation("not-a-url", rendererFile)).toBe(false);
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

		// External https link: prevent in-window navigation and open externally.
		const extPrevent = vi.fn();
		willNavigate?.({ preventDefault: extPrevent }, "https://example.com/article");
		expect(extPrevent).toHaveBeenCalledTimes(1);
		expect(mocks.openExternal).toHaveBeenCalledWith("https://example.com/article");

		// Dangerous protocols: prevent navigation and never call openExternal.
		mocks.openExternal.mockClear();
		const filePrevent = vi.fn();
		willNavigate?.({ preventDefault: filePrevent }, "file:///etc/passwd");
		expect(filePrevent).toHaveBeenCalledTimes(1);

		const jsPrevent = vi.fn();
		willNavigate?.({ preventDefault: jsPrevent }, "javascript:alert(1)");
		expect(jsPrevent).toHaveBeenCalledTimes(1);
		expect(mocks.openExternal).not.toHaveBeenCalled();

		// Legitimate packaged renderer URL: allow navigation without preventDefault.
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

	it("allows same-origin dev server navigation in will-navigate", () => {
		process.env.ELECTRON_RENDERER_URL = "http://localhost:5173";
		createWindow("light", true);
		const willNavigate = mocks.getWillNavigateHandler();
		expect(willNavigate).toBeDefined();

		const selfPrevent = vi.fn();
		willNavigate?.({ preventDefault: selfPrevent }, "http://localhost:5173/?theme=light#home");
		expect(selfPrevent).not.toHaveBeenCalled();
		expect(mocks.openExternal).not.toHaveBeenCalled();

		const extPrevent = vi.fn();
		willNavigate?.({ preventDefault: extPrevent }, "https://docs.example.com");
		expect(extPrevent).toHaveBeenCalledTimes(1);
		expect(mocks.openExternal).toHaveBeenCalledWith("https://docs.example.com");
	});
});
