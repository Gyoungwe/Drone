import "@fontsource-variable/inter";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { AppErrorBoundary } from "./components/AppErrorBoundary";
import { SplashHost } from "./components/shell/SplashHost";
import { MobileBootstrapHost } from "./mobile-bridge/MobileBootstrapHost";
// 宿主 API 挂载（副作用）：必须在任何插件代码可能运行之前执行，因此置于 theme store init 之前
import { useDesktopPrefsStore } from "./stores/desktop-prefs";
import { useThemeStore } from "./stores/theme";
import { useUiPreferencesStore } from "./stores/ui-preferences";
import "./styles/globals.css";
import "./styles/drone-tokens.css";
import { AppV2 } from "./v2/AppV2";

const root = document.getElementById("root");
if (!root) throw new Error("root element not found");

const reactRoot = createRoot(root);

if (typeof window !== "undefined" && !window.pi) {
	// 移动端浏览器 / Capacitor 原生壳 / Orca 手机模拟器：经 WebSocket 配对门禁自举 window.pi
	reactRoot.render(
		<StrictMode>
			<MobileBootstrapHost />
		</StrictMode>,
	);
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
