import type { BotRunRecord, BotSummary } from "@drone/shared";
import { create } from "zustand";
import { getPi } from "../api";

/** 名册里的一行：全局名册（自带 + 用户级）与当前项目里带的定义分开成行，项目那份不顶替自带的。 */
export interface BotRow {
	/** 行键：全局行用 bot id，项目行加 `project:` 前缀（项目行可能和全局行同 id）。 */
	key: string;
	bot: BotSummary;
	/** 读取详情 / 确认时带的项目目录（只有项目行有）。 */
	cwd?: string;
	/** 项目里的定义声明了主 bot 的编号：不会顶替自带主 bot，单独一行标明冲突。 */
	mainConflict: boolean;
}

interface BotsState {
	rows: BotRow[];
	/** 每个 bot 最近一次工作（判断「上一次没做成」）；键是行键。 */
	lastRuns: Record<string, BotRunRecord | null>;
	cwd: string | null;
	loading: boolean;
	loaded: boolean;
	error: string | null;
	selectedKey: string | null;
	/** 递增的请求序号：过期的读取结果不覆盖新的。 */
	seq: number;
	load: (cwd: string | null) => Promise<void>;
	select: (key: string | null) => void;
	/** 别的页面（日程）要求打开某个 bot 的编辑表单：Bot 页读到后选中它并打开表单，再清掉。 */
	pendingEdit: string | null;
	requestEdit: (botId: string | null) => void;
}

/** 全局名册 + 项目名册里 source=project 的行（同 id 也分开显示）。 */
export function mergeRosterRows(global: BotSummary[], scoped: BotSummary[], cwd: string | null): BotRow[] {
	const rows: BotRow[] = global.map((bot) => ({ key: bot.id, bot, mainConflict: false }));
	if (!cwd) return rows;
	for (const bot of scoped) {
		if (bot.source !== "project") continue;
		const mainConflict = bot.main || global.some((other) => other.main && other.id === bot.id);
		rows.push({ key: `project:${bot.id}`, bot: { ...bot, main: false }, cwd, mainConflict });
	}
	return rows;
}

async function latestRun(botId: string): Promise<BotRunRecord | null> {
	const page = await getPi().listBotRuns({ botId, limit: 1 });
	return page.runs[0] ?? null;
}

export const useBotsStore = create<BotsState>((set, get) => ({
	rows: [],
	lastRuns: {},
	cwd: null,
	loading: false,
	loaded: false,
	error: null,
	selectedKey: null,
	seq: 0,

	load: async (cwd) => {
		const seq = get().seq + 1;
		set({ seq, loading: true, error: null, cwd });
		try {
			const pi = getPi();
			const [global, scoped] = await Promise.all([
				pi.listBots({}),
				cwd ? pi.listBots({ cwd }) : Promise.resolve([]),
			]);
			const rows = mergeRosterRows(global, scoped, cwd);
			const runs = await Promise.all(
				rows.map(async (row) => [row.key, await latestRun(row.bot.id)] as const),
			);
			if (get().seq !== seq) return;
			set({ rows, lastRuns: Object.fromEntries(runs), loading: false, loaded: true });
		} catch (error) {
			if (get().seq !== seq) return;
			set({ loading: false, loaded: true, error: error instanceof Error ? error.message : String(error) });
		}
	},

	select: (key) => set({ selectedKey: key }),
	pendingEdit: null,
	requestEdit: (botId) => set({ pendingEdit: botId }),
}));
