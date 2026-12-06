import type { BotScheduleEntry, WaitRecord } from "@drone/shared";
import { getPi } from "../../api";
import { cleanSchedule } from "../../components/bots/BotScheduleEditor";
import { type MessageKey, translate, useI18nStore } from "../../i18n";
import { useBotsStore } from "../../stores/bots";
import { pushToast } from "../../stores/toasts";
import { saveBotPatch } from "../bots/bot-actions";
import { askConfirm } from "../confirm-store";
import type { ScheduleItem } from "./schedule-model";

const tr = (key: MessageKey) => translate(useI18nStore.getState().language, key);

type ListChange = (list: readonly BotScheduleEntry[]) => BotScheduleEntry[];

/** 改某个 bot 的日程表：读当前详情 → 改 → 写回定义文件（自带的先复制成用户版，见 saveBotPatch）。 */
async function changeSchedule(botId: string, change: ListChange): Promise<void> {
	const detail = await getPi().getBot({ id: botId });
	if (!detail) throw new Error(`bot-not-found: ${botId}`);
	await saveBotPatch(
		detail,
		{ schedule: change(detail.schedule).map(cleanSchedule) },
		useBotsStore.getState().cwd,
	);
}

export const reportScheduleFailure = (error: unknown) =>
	pushToast("error", "schedule.v2.toast.failed", error instanceof Error ? error.message : String(error));

async function withToast(work: Promise<void>, key: MessageKey): Promise<void> {
	await work;
	pushToast("info", key);
}

export function setScheduleEnabled(item: ScheduleItem, enabled: boolean): Promise<void> {
	const work = changeSchedule(item.botId, (list) =>
		list.map((entry, i) => (i === item.index ? { ...entry, enabled } : entry)),
	);
	return withToast(work, enabled ? "schedule.v2.toast.resumed" : "schedule.v2.toast.paused");
}

export function removeSchedule(item: ScheduleItem): Promise<void> {
	const work = changeSchedule(item.botId, (list) => list.filter((_, i) => i !== item.index));
	return withToast(work, "schedule.v2.toast.removed");
}

/**
 * 保存编辑器的结果：新建 = 追加到所选 bot；编辑同一 bot = 原位替换；换了 bot = 从原 bot 移除再追加到新 bot
 * （先追加后移除：中途失败时最多多一条，不会丢）。
 */
export async function saveSchedule(
	original: ScheduleItem | null,
	botId: string,
	entry: BotScheduleEntry,
): Promise<void> {
	if (original && original.botId === botId) {
		const work = changeSchedule(botId, (list) =>
			list.map((item, i) => (i === original.index ? entry : item)),
		);
		return withToast(work, "schedule.v2.toast.saved");
	}
	await changeSchedule(botId, (list) => [...list, entry]);
	if (original) await changeSchedule(original.botId, (list) => list.filter((_, i) => i !== original.index));
	pushToast("info", original ? "schedule.v2.toast.saved" : "schedule.v2.toast.created");
}

/** 立即试跑：宿主把这条放进分派队列（确认、项目信任、后台开关照到点的规矩），做完进运行记录。 */
export async function runScheduleNow(item: ScheduleItem): Promise<void> {
	await getPi().runRoutineNow({ botId: item.botId, index: item.index });
}

/** 立即触发一条待触发的 bot_wait：复用后端 waitRelay 唤醒路径。 */
export async function triggerWaitNowSchedule(wait: WaitRecord): Promise<void> {
	await getPi().triggerWaitNow(wait.id);
	pushToast("info", "schedule.v2.waitTriggeredToast");
}

/** 修改一条待触发 bot_wait 的触发时间。 */
export async function rescheduleWaitSchedule(waitId: string, deadlineAt: string): Promise<void> {
	await getPi().updateWait({ id: waitId, deadlineAt });
	pushToast("info", "schedule.v2.waitRescheduledToast");
}

/** 取消一条待触发的 bot_wait：弹出二次确认，确认后调用 cancelWait。 */
export async function cancelWaitSchedule(wait: WaitRecord): Promise<boolean> {
	const ok = await askConfirm({
		title: tr("schedule.v2.waitConfirmCancel"),
		body: tr("schedule.v2.waitConfirmCancelBody"),
		confirmLabel: tr("schedule.v2.waitCancel"),
		danger: true,
	});
	if (!ok) return false;
	await getPi().cancelWait(wait.id);
	pushToast("info", "schedule.v2.waitCancelledToast");
	return true;
}
