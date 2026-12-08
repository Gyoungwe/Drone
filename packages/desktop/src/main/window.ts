import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ThemeMode } from "@drone/shared";
import { BrowserWindow, nativeTheme, screen, shell } from "electron";

const MAIN_DIR = import.meta.dirname;
const ALLOWED_EXTERNAL_PROTOCOLS = new Set(["http:", "https:", "mailto:"]);
const ALLOWED_SUBFRAME_REDIRECT_PROTOCOLS = new Set(["http:", "https:", "drone-html:"]);
const helperWindows = new WeakSet<object>();

/** 标记内部隐藏辅助窗口（如 PDF 离屏渲染窗），避免混入主窗口事件广播、主题同步、Dock 激活与托盘唤出。 */
export function markHelperWindow(win: object): void {
	helperWindows.add(win);
}

export function isHelperWindow(win: object): boolean {
	return helperWindows.has(win);
}

/** 返回所有用户可见/主界面应用窗口（排除内部隐藏辅助窗口）。 */
export function getAppWindows(): BrowserWindow[] {
	return BrowserWindow.getAllWindows().filter((win) => !helperWindows.has(win));
}

function hasAsciiControlChars(value: string): boolean {
	for (let i = 0; i < value.length; i += 1) {
		const code = value.charCodeAt(i);
		if (code < 0x20 || code === 0x7f) return true;
	}
	return false;
}

/** 仅允许通过系统浏览器/邮件客户端打开 http(s) 与 mailto 外链，阻断 file/javascript/data 等危险协议与控制字符 */
export function isAllowedExternalUrl(rawUrl: string): boolean {
	if (typeof rawUrl !== "string" || hasAsciiControlChars(rawUrl)) return false;
	const trimmed = rawUrl.trim();
	if (!trimmed) return false;
	try {
		return ALLOWED_EXTERNAL_PROTOCOLS.has(new URL(trimmed).protocol);
	} catch {
		return false;
	}
}

/** 仅允许主窗口导航到自身开发服务器同源地址或打包后的 renderer/index.html（兼容 ?theme= 与 #hash） */
export function isAllowedAppNavigation(
	targetUrl: string,
	rendererFilePath: string,
	devServerUrl?: string,
): boolean {
	if (typeof targetUrl !== "string" || hasAsciiControlChars(targetUrl)) return false;
	const trimmed = targetUrl.trim();
	if (!trimmed) return false;
	try {
		const target = new URL(trimmed);
		if (devServerUrl) {
			const dev = new URL(devServerUrl);
			if (dev.protocol !== "http:" && dev.protocol !== "https:") return false;
			return target.origin !== "null" && target.origin === dev.origin;
		}
		if (target.protocol !== "file:") return false;
		return resolve(fileURLToPath(target)) === resolve(rendererFilePath);
	} catch {
		return false;
	}
}

/** 子框架（如侧栏网页预览或 drone-html:// 交互图）重定向仅允许安全协议，且绝不转交系统浏览器外开 */
export function isAllowedSubframeRedirect(rawUrl: string): boolean {
	if (typeof rawUrl !== "string" || hasAsciiControlChars(rawUrl)) return false;
	const trimmed = rawUrl.trim();
	if (!trimmed) return false;
	try {
		return ALLOWED_SUBFRAME_REDIRECT_PROTOCOLS.has(new URL(trimmed).protocol);
	} catch {
		return false;
	}
}

function openExternalSafely(rawUrl: string): void {
	const cleaned = rawUrl.trim();
	void shell.openExternal(cleaned).catch((error: unknown) => {
		console.warn("[window] failed to open external URL:", cleaned, error);
	});
}

/** 窗口启动底色跟随主题，避免深色模式下启动白闪（也是开屏动画的底色）。与 renderer bg-canvas 同色 */
function windowBackground(theme: "dark" | "light"): string {
	return theme === "dark" ? "#171717" : "#ffffff";
}

/** 解析保存的主题为明确的深浅色（system 时跟随系统），窗口底色与 ?theme= 传参同源 */
export function resolveTheme(theme: ThemeMode | undefined): "dark" | "light" {
	return theme === "dark" || (theme !== "light" && nativeTheme.shouldUseDarkColors) ? "dark" : "light";
}

/**
 * Windows frameless 窗口右上角的系统按钮（最小化/最大化/关闭）覆盖层参数。
 * 颜色与顶栏 bg-canvas 一致保证无色差；height 与顶栏 h-12（48px）对齐让按钮垂直居中。
 */
function titleBarOverlay(theme: "dark" | "light"): Electron.TitleBarOverlay {
	return {
		color: windowBackground(theme),
		symbolColor: theme === "dark" ? "#fafafa" : "#17171a",
		height: 48,
	};
}

/** 主题切换后同步窗口底色与 Windows 窗口按钮覆盖层（macOS 红绿灯由系统绘制，无需处理） */
export function applyChromeTheme(mode: ThemeMode): void {
	const resolved = resolveTheme(mode);
	for (const win of getAppWindows()) {
		win.setBackgroundColor(windowBackground(resolved));
		if (process.platform === "win32") win.setTitleBarOverlay(titleBarOverlay(resolved));
	}
}

const FALLBACK_WORK_AREA = { width: 1440, height: 900 };

/** 根据主显示器工作区计算非全屏初始窗口尺寸，四周留出桌面边距，避免顶到菜单栏与 Dock */
export function computeInitialWindowSize(workArea?: { width: number; height: number }): {
	width: number;
	height: number;
} {
	const area = workArea ?? screen?.getPrimaryDisplay?.()?.workArea ?? FALLBACK_WORK_AREA;
	const width = Math.min(1280, Math.max(640, Math.min(area.width - 64, Math.round(area.width * 0.86))));
	const height = Math.min(820, Math.max(480, Math.min(area.height - 56, Math.round(area.height * 0.86))));
	return { width, height };
}

export interface CreateWindowPaths {
	readonly preloadDir?: string;
	readonly rendererDir?: string;
}

/** hidden：登录启动只开托盘（P11/P20），窗口创建但不显示，从托盘唤出。 */
export function createWindow(
	theme: "dark" | "light" = "light",
	hidden = false,
	paths: CreateWindowPaths = {},
): BrowserWindow {
	const { width, height } = computeInitialWindowSize();
	const preloadDir = paths.preloadDir ?? join(MAIN_DIR, "../preload");
	const rendererDir = paths.rendererDir ?? join(MAIN_DIR, "../renderer");
	const window = new BrowserWindow({
		width,
		height,
		minWidth: 640,
		minHeight: 480,
		show: false,
		// macOS：hiddenInset 红绿灯嵌入顶栏；Windows：frameless + 右上角系统按钮覆盖层；
		// Linux 不支持覆盖层，保留原生框架（不指定 titleBarStyle）
		...(process.platform === "darwin"
			? { titleBarStyle: "hiddenInset" as const, trafficLightPosition: { x: 16, y: 16 } }
			: {}),
		...(process.platform === "win32"
			? { titleBarStyle: "hidden" as const, titleBarOverlay: titleBarOverlay(theme) }
			: {}),
		backgroundColor: windowBackground(theme),
		webPreferences: {
			preload: join(preloadDir, "index.cjs"),
			contextIsolation: true,
			nodeIntegration: false,
			sandbox: true,
			// 页面不可见（最小化/锁屏/屏保）时不节流 setTimeout 等 timer：
			// agent 后台跑任务时的提醒计时（voice-alerts 安静窗口）不能被 Chromium 后台节流推迟到每分钟一次
			backgroundThrottling: false,
		},
	});

	window.on("ready-to-show", () => {
		if (!hidden) window.show();
	});

	const rendererHtmlPath = join(rendererDir, "index.html");
	const guardMainNavigation = (
		event: Electron.Event & { isMainFrame?: boolean; url?: string },
		legacyUrl?: string,
		_isInPlace?: boolean,
		legacyIsMainFrame?: boolean,
	): void => {
		const targetUrl = typeof event.url === "string" ? event.url : (legacyUrl ?? "");
		const isMainFrame =
			typeof event.isMainFrame === "boolean" ? event.isMainFrame : (legacyIsMainFrame ?? true);
		if (!isMainFrame) {
			if (!isAllowedSubframeRedirect(targetUrl)) {
				event.preventDefault();
				console.warn("[window] blocked subframe redirect:", targetUrl);
			}
			return;
		}
		if (isAllowedAppNavigation(targetUrl, rendererHtmlPath, process.env.ELECTRON_RENDERER_URL)) return;
		event.preventDefault();
		if (isAllowedExternalUrl(targetUrl)) {
			openExternalSafely(targetUrl);
		} else {
			console.warn("[window] blocked main-window navigation:", targetUrl);
		}
	};

	window.webContents.setWindowOpenHandler((details) => {
		if (isAllowedExternalUrl(details.url)) {
			openExternalSafely(details.url);
		} else {
			console.warn("[window] blocked external URL with disallowed protocol:", details.url);
		}
		return { action: "deny" };
	});

	window.webContents.on("will-navigate", guardMainNavigation);
	window.webContents.on("will-redirect", guardMainNavigation);

	// 已解析主题经 query 传给 renderer（bootstrap-theme.ts 首帧前写入 data-theme）
	if (process.env.ELECTRON_RENDERER_URL) {
		const url = new URL(process.env.ELECTRON_RENDERER_URL);
		url.searchParams.set("theme", theme);
		void window.loadURL(url.toString());
	} else {
		void window.loadFile(rendererHtmlPath, { search: `theme=${theme}` });
	}

	return window;
}
