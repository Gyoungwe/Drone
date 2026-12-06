import type { DispatchEvent } from "@drone/shared";
import { useCallback, useEffect, useRef, useState } from "react";
import { subscribeDispatchChanged } from "../../lib/pi-events";
import { pushToast } from "../../stores/toasts";
import { reportScheduleFailure, runScheduleNow } from "./schedule-actions";
import { itemKey, runMatches, type ScheduleItem } from "./schedule-model";

/** 试跑走到头的留痕：做完、没做成、中断、被跳过 / 拒绝，或停在等你确认。 */
const SETTLED = new Set([
	"completed",
	"failed",
	"interrupted",
	"skipped",
	"rejected",
	"awaiting-confirmation",
]);

export const settlesTrial = (event: DispatchEvent) =>
	event.source === "schedule" && event.triggerId.includes("@manual-") && SETTLED.has(event.kind);

const without = (set: ReadonlySet<string>, key: string) => new Set([...set].filter((item) => item !== key));

/**
 * 立即试跑：宿主接下后提示「已开始」，流光细线一直亮到留痕里这条试跑走到头（按 bot + 日程名称对上）。
 * 宿主拒绝（找不到这条、bot 停用等）直接报错并熄灭。
 */
export function useRunNow(items: readonly ScheduleItem[]) {
	const [running, setRunning] = useState<ReadonlySet<string>>(new Set());
	const itemsRef = useRef(items);
	itemsRef.current = items;
	const runningRef = useRef(running);
	runningRef.current = running;

	useEffect(
		() =>
			subscribeDispatchChanged(({ event }) => {
				if (!settlesTrial(event)) return;
				const done = itemsRef.current.find(
					(item) => runningRef.current.has(item.key) && runMatches(item, event),
				);
				if (!done) return;
				setRunning((prev) => without(prev, done.key));
				pushToast(
					event.kind === "completed" ? "info" : "warning",
					"schedule.v2.toast.finished",
					event.summary || event.reason,
				);
			}),
		[],
	);

	const run = useCallback((item: ScheduleItem) => {
		const key = itemKey(item.botId, item.index);
		setRunning((prev) => new Set(prev).add(key));
		runScheduleNow(item)
			.then(() => pushToast("info", "schedule.v2.toast.queued", `${item.entry.name} · ${item.bot.name}`))
			.catch((error: unknown) => {
				setRunning((prev) => without(prev, key));
				reportScheduleFailure(error);
			});
	}, []);
	return { running, run };
}
