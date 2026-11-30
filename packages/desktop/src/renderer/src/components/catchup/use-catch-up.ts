import type { CatchUp } from "@drone/shared";
import { useCallback, useEffect, useState } from "react";
import { getPi } from "../../api";

/**
 * 晨间简报的数据：打开时读一次，之后跟着留痕变化重读。「看过了」只推进「发生过的」起点（后端），
 * 等你定的事要处理掉（回报类，与任务书卡共用交接记录里的同一个「已处理」）或在 Bot 页确认（等确认类）才消失。
 */
export function useCatchUp() {
	const [data, setData] = useState<CatchUp | null>(null);
	const [error, setError] = useState<string | null>(null);
	useEffect(() => {
		let live = true;
		const load = () =>
			getPi()
				.getCatchUp()
				.then((next) => live && setData(next))
				.catch(() => undefined);
		void load();
		const off = getPi().onDispatchChanged(() => void load());
		// 任务书卡上标了「已处理」也会让这里的回报类等你定消失（同一个标记，在交接记录里）。
		const offHandoff = getPi().onHandoffChanged(() => void load());
		return () => {
			live = false;
			off();
			offHandoff();
		};
	}, []);
	const act = useCallback(async (action: () => Promise<CatchUp>) => {
		setError(null);
		try {
			setData(await action());
		} catch (failure) {
			setError(failure instanceof Error ? failure.message : String(failure));
		}
	}, []);
	const markSeen = useCallback(() => act(() => getPi().markCatchUpSeen()), [act]);
	const resolve = useCallback((taskId: string) => act(() => getPi().resolveDispatchTask(taskId)), [act]);
	return { data, error, markSeen, resolve };
}
