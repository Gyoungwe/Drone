import { useEffect } from "react";
import { useT } from "../i18n";
import { notifyCompletion } from "../lib/completion-notify";
import { initDailyDir } from "../lib/daily";
import { onTurnSettled } from "../lib/turn-settled";
import { syncPluginCaller } from "../plugins/caller";
import { initUiPlugins } from "../plugins/loader";
import { finishSplash } from "../splash";
import { useComputeStore } from "../stores/compute";
import { initResearchSkillUpdateStore } from "../stores/research-skill-update";
import { useSessionsStore } from "../stores/sessions";
import { initUpdateStore } from "../stores/update";

/**
 * 外壳一次性启动（新旧外壳共用）：开屏就绪信号、更新状态、日常目录、UI 插件、算力；
 * 外加插件调用方随活动会话同步、回合结束系统通知。
 */
export function useAppBootstrap(activeSessionId: string | null): void {
	useEffect(() => {
		void syncPluginCaller(activeSessionId).catch((error) =>
			console.error("Plugin caller selection failed", error),
		);
	}, [activeSessionId]);

	const tNotify = useT();
	// P11：回合结束 → 后台系统通知 / 提示音；点击通知切到该会话
	useEffect(
		() =>
			onTurnSettled((sessionId) =>
				notifyCompletion("done", tNotify("notify.doneTitle"), tNotify("notify.doneBody"), () =>
					useSessionsStore.getState().switchSession(sessionId),
				),
			),
		[tNotify],
	);

	useEffect(() => {
		// 开屏就绪信号：首批数据（模型列表 + 恢复标签页）settle 后收场（finishSplash 幂等）
		void Promise.allSettled([
			useSessionsStore.getState().loadModels(),
			useSessionsStore.getState().restoreTabs(),
		]).then(() => finishSplash());
		initUpdateStore();
		initResearchSkillUpdateStore();
		// 日常空间目录缓存（pill/轨道/侧栏的空间归属判定依赖；失败静默，入口退化为不显示）
		void initDailyDir();
		// UI 插件加载链路（总开关关时只订阅事件，零开销）
		void initUiPlugins();
		const disposeCompute = useComputeStore.getState().init();
		void Promise.allSettled([
			useComputeStore.getState().refresh(),
			useComputeStore.getState().refreshJobs(),
			useComputeStore.getState().refreshOnboarding(),
		]);
		return disposeCompute;
	}, []);
}
