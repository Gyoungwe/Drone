import interLatinExtWoff2 from "@fontsource-variable/inter/files/inter-latin-ext-wght-normal.woff2";
import interLatinWoff2 from "@fontsource-variable/inter/files/inter-latin-wght-normal.woff2";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { AppErrorBoundary } from "./components/AppErrorBoundary";
import { SplashHost } from "./components/shell/SplashHost";
// 宿主 API 挂载（副作用）：必须在任何插件代码可能运行之前执行，因此置于 theme store init 之前
import { useDesktopPrefsStore } from "./stores/desktop-prefs";
import { useThemeStore } from "./stores/theme";
import { useUiPreferencesStore } from "./stores/ui-preferences";
import "./styles/globals.css";
import "./styles/drone-tokens.css";
import { AppV2 } from "./v2/AppV2";

/** 仅按需注入 Inter Variable 的 latin / latin-ext 子集（跳过 cyrillic/greek/vietnamese 省 ~83 KB）。 */
if (typeof document !== "undefined") {
	const style = document.createElement("style");
	style.dataset.font = "inter-variable-latin";
	style.textContent = [
		`@font-face{font-family:'Inter Variable';font-style:normal;font-display:swap;font-weight:100 900;src:url(${JSON.stringify(interLatinExtWoff2)}) format('woff2-variations');unicode-range:U+0100-02BA,U+02BD-02C5,U+02C7-02CC,U+02CE-02D7,U+02DD-02FF,U+0304,U+0308,U+0329,U+1D00-1DBF,U+1E00-1E9F,U+1EF2-1EFF,U+2020,U+20A0-20AB,U+20AD-20C0,U+2113,U+2C60-2C7F,U+A720-A7FF;}`,
		`@font-face{font-family:'Inter Variable';font-style:normal;font-display:swap;font-weight:100 900;src:url(${JSON.stringify(interLatinWoff2)}) format('woff2-variations');unicode-range:U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+0304,U+0308,U+0329,U+2000-206F,U+20AC,U+2122,U+2191,U+2193,U+2212,U+2215,U+FEFF,U+FFFD;}`,
	].join("");
	document.head.appendChild(style);
}

const root = document.getElementById("root");
if (!root) throw new Error("root element not found");

const reactRoot = createRoot(root);

if (typeof window !== "undefined" && !window.pi) {
	// 移动端浏览器 / Capacitor 原生壳 / Orca 手机模拟器：按需动态加载 WebSocket 配对门禁自举 window.pi
	void import("./mobile-bridge/MobileBootstrapHost").then(({ MobileBootstrapHost }) => {
		reactRoot.render(
			<StrictMode>
				<MobileBootstrapHost />
			</StrictMode>,
		);
	});
} else {
	// 桌面端 Electron preload 已注入 window.pi：零开销直通
	void Promise.all([
		useThemeStore.getState().init(),
		useUiPreferencesStore.getState().init(),
		useDesktopPrefsStore.getState().init(),
	]).finally(() => {
		reactRoot.render(
			<StrictMode>
				{/* 全局边界：渲染期异常（含 #185 无限更新类）落到可恢复错误页而非整窗白屏 */}
				<AppErrorBoundary>
					<AppV2 />
					{/* 启动动画：盖在外壳之上，播完自卸载 */}
					<SplashHost version={import.meta.env.DRONE_VERSION} />
				</AppErrorBoundary>
			</StrictMode>,
		);
	});
}
