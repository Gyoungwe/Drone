import { useEffect } from "react";
import { useT } from "../i18n";
import { notifyCompletion } from "../lib/completion-notify";
import { initDailyDir } from "../lib/daily";
import { onTurnSettled } from "../lib/turn-settled";
import { useComputeStore } from "../stores/compute";
import { useHandoffAttentionStore } from "../stores/handoff-attention";
import { initResearchSkillUpdateStore } from "../stores/research-skill-update";
import { useSessionsStore } from "../stores/sessions";
import { initUpdateStore } from "../stores/update";

/**
 * 外壳一次性启动：首批数据、更新状态、日常目录、算力，外加回合结束系统通知。
 * 渲染页不加载、不执行任何插件界面代码：不拉插件界面包，也不登记插件调用方（T726 评审）。
 */
export function useAppBootstrap(): void {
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
		// 首批数据：模型列表 + 恢复标签页（各自失败只影响自身，互不阻塞）
		void Promise.allSettled([
			useSessionsStore.getState().loadModels(),
			useSessionsStore.getState().restoreTabs(),
		]);
		const disposeUpdate = initUpdateStore();
		const disposeResearchSkillUpdate = initResearchSkillUpdateStore();
		// 日常空间目录缓存（pill/轨道/侧栏的空间归属判定依赖；失败静默，入口退化为不显示）
		void initDailyDir();
		const disposeCompute = useComputeStore.getState().init();
		void Promise.allSettled([useComputeStore.getState().refresh(), useComputeStore.getState().refreshJobs()]);
		return () => {
			disposeCompute();
			disposeUpdate();
			disposeResearchSkillUpdate();
			useHandoffAttentionStore.getState().reset();
		};
	}, []);
}
