import "@fontsource-variable/inter";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { AppErrorBoundary } from "./components/AppErrorBoundary";
import { SplashHost } from "./components/shell/SplashHost";
// 宿主 API 挂载（副作用）：必须在任何插件代码可能运行之前执行，因此置于 theme store init 之前
import "./plugins/host-api";
import { useDesktopPrefsStore } from "./stores/desktop-prefs";
import { useThemeStore } from "./stores/theme";
import { useUiPreferencesStore } from "./stores/ui-preferences";
import "./styles/globals.css";
import "./styles/drone-tokens.css";
import { AppV2 } from "./v2/AppV2";

const root = document.getElementById("root");
if (!root) throw new Error("root element not found");

// render 前先恢复主题/背景/UI 偏好（一次 IPC），避免深色模式启动闪白与轨道开关闪现
void Promise.all([
	useThemeStore.getState().init(),
	useUiPreferencesStore.getState().init(),
	useDesktopPrefsStore.getState().init(),
]).finally(() => {
	createRoot(root).render(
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
