import type { HandoffRecord } from "@drone/shared";
import { create } from "zustand";
import { getPi } from "../api";

/** 用户点过「我已处理」的回报（交接编号 + 提交时间；bot 重交一次就又算等你定）。 */
const HANDLED_KEY = "drone.handoffs.handled";
/** 每个 bot 启动时读最近几份交接来数「等你定」。 */
const RECENT_PER_BOT = 50;

/** 卡住了且带问题、由 bot 自己交的回报：要用户来定。宿主代记的「卡住了」没有问题，不算。 */
export function handoffAsksUser(record: HandoffRecord): boolean {
	const report = record.report;
	return report?.author === "bot" && report.verdict === "blocked" && report.questions.length > 0;
}

export function handledKey(record: HandoffRecord): string {
	return `${record.handoffId}:${record.report?.submittedAt ?? 0}`;
}

/** 本机存的「已处理」清单；内容不是字符串数组（被手改、损坏）就当作空清单。 */
function readHandled(): string[] {
	try {
		const parsed: unknown = JSON.parse(localStorage.getItem(HANDLED_KEY) ?? "[]");
		return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
	} catch {
		return [];
	}
}

interface HandoffAttentionState {
	/** 等你定的交接：交接编号 → 交给的 bot 编号。 */
	waiting: Record<string, string>;
	handled: string[];
	started: boolean;
	/** 已经读过最近交接的 bot 编号。 */
	scanned: string[];
	error: string | null;
	/** 订阅变化（应用生命周期内一次），并读全局与当前项目名册里还没读过的 bot 的最近交接。 */
	start: (cwd: string | null) => Promise<void>;
	apply: (record: HandoffRecord) => void;
	markHandled: (record: HandoffRecord) => void;
}

export const useHandoffAttentionStore = create<HandoffAttentionState>((set, get) => ({
	waiting: {},
	handled: [],
	started: false,
	scanned: [],
	error: null,

	start: async (cwd) => {
		try {
			const pi = getPi();
			if (!get().started) {
				set({ started: true, handled: readHandled() });
				pi.onHandoffChanged(({ handoff }) => get().apply(handoff));
			}
			const bots = [...(await pi.listBots({})), ...(cwd ? await pi.listBots({ cwd }) : [])];
			for (const id of new Set(bots.map((bot) => bot.id))) {
				if (get().scanned.includes(id)) continue;
				set((state) => ({ scanned: [...state.scanned, id] }));
				const page = await pi.listHandoffs({ botId: id, limit: RECENT_PER_BOT });
				for (const record of page.handoffs) get().apply(record);
			}
		} catch (error) {
			set({ error: error instanceof Error ? error.message : String(error) });
		}
	},

	apply: (record) =>
		set((state) => {
			const asks = handoffAsksUser(record) && !state.handled.includes(handledKey(record));
			if (asks === record.handoffId in state.waiting) return state;
			const waiting = { ...state.waiting };
			if (asks) waiting[record.handoffId] = record.toBotId;
			else delete waiting[record.handoffId];
			return { waiting };
		}),

	markHandled: (record) => {
		const handled = [...get().handled, handledKey(record)];
		localStorage.setItem(HANDLED_KEY, JSON.stringify(handled));
		set({ handled });
		get().apply(record);
	},
}));

/** 某个 bot（或全部）等你定的交接份数。 */
export function countWaitingHandoffs(waiting: Record<string, string>, botId?: string): number {
	return Object.values(waiting).filter((id) => botId === undefined || id === botId).length;
}
