import type { HandoffRecord } from "@drone/shared";
import { create } from "zustand";
import { getPi } from "../api";
import { subscribeHandoffChanged } from "../lib/pi-events";

/** 每个 bot 启动时读最近几份交接来数「等你定」。 */
const RECENT_PER_BOT = 50;

/**
 * 卡住了且带问题、或带着还没定的候选、由 bot 自己交的回报：要用户来定。宿主代记的「卡住了」没有问题，不算。
 * 用户对这一份回报标过「已处理」（记录里的 handled 对得上它的提交时间）就不算；bot 重交后重新算。
 */
export function handoffAsksUser(record: HandoffRecord): boolean {
	const report = record.report;
	if (report?.author !== "bot" || record.handled?.submittedAt === report.submittedAt) return false;
	if (report.verdict === "blocked" && report.questions.length > 0) return true;
	// T676：带候选、还有没定的（签名核对得过才算，核对不过的候选不能采纳）。
	const decided = new Set(
		(record.adoptions ?? []).filter((a) => a.submittedAt === report.submittedAt).map((a) => a.index),
	);
	const pending = (report.candidates ?? []).some((_, index) => !decided.has(index));
	return pending && record.signatureValid === true;
}

interface HandoffAttentionState {
	/** 等你定的交接：交接编号 → 交给的 bot 编号。 */
	waiting: Record<string, string>;
	started: boolean;
	/** 已经读过最近交接的 bot 编号。 */
	scanned: string[];
	error: string | null;
	/** 订阅变化（应用生命周期内一次），并读全局与当前项目名册里还没读过的 bot 的最近交接。 */
	start: (cwd: string | null) => Promise<void>;
	apply: (record: HandoffRecord) => void;
	/** 标为已处理：宿主写进这份记录（重签），之后按记录里的标记算。 */
	markHandled: (record: HandoffRecord) => Promise<void>;
	/** 退订并复位交接提醒订阅（幂等，用于卸载或移动端重配切换 window.pi）。 */
	reset: () => void;
}

const handoffSubscription: { unsub: (() => void) | null } = { unsub: null };

export const useHandoffAttentionStore = create<HandoffAttentionState>((set, get) => ({
	waiting: {},
	started: false,
	scanned: [],
	error: null,

	start: async (cwd) => {
		try {
			const pi = getPi();
			if (!get().started) {
				set({ started: true });
				handoffSubscription.unsub = subscribeHandoffChanged(({ handoff }) => get().apply(handoff));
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
			const asks = handoffAsksUser(record);
			const inWaiting = record.handoffId in state.waiting;
			if (asks === inWaiting) return state;
			const waiting = { ...state.waiting };
			if (asks) waiting[record.handoffId] = record.toBotId;
			else delete waiting[record.handoffId];
			return { waiting };
		}),

	markHandled: async (record) => {
		get().apply(await getPi().markHandoffHandled(record.handoffId));
	},

	reset: () => {
		const unsub = handoffSubscription.unsub;
		handoffSubscription.unsub = null;
		unsub?.();
		set({ waiting: {}, started: false, scanned: [], error: null });
	},
}));
