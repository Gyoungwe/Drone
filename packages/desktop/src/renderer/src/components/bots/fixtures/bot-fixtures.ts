import type { BotDetail, BotRunRecord, BotSummary, ModelPrefs, PiApi } from "@drone/shared";
import { vi } from "vitest";

/** 测试用的 bot 摘要（全部字段齐全，按需覆盖）。 */
export function bot(id: string, overrides: Partial<BotSummary> = {}): BotSummary {
	return {
		id,
		name: id,
		description: `${id} 的一句话说明`,
		source: "builtin",
		approval: "builtin",
		confirmedBefore: false,
		state: "ready",
		issues: [],
		tools: ["read", "grep"],
		enabled: true,
		memoryAccess: { global: "readwrite", project: "readwrite" },
		permission: "ask",
		schedule: [],
		playbooks: [],
		working: false,
		main: false,
		overridesBuiltin: false,
		...overrides,
	};
}

export function detailOf(summary: BotSummary, prompt = `${summary.name} 的岗位说明`): BotDetail {
	return { ...summary, prompt };
}

const EMPTY_PREFS: ModelPrefs = {
	hiddenModels: {},
	subagentModels: {},
	subagentThinking: {},
	backgroundReviewerModel: false,
};

/** 模拟的 window.pi（只放 Bot 页用到的方法）；名册与详情按传入的数组回答。 */
export function botsBridge(roster: BotSummary[], runs: Record<string, BotRunRecord[]> = {}) {
	const state = { roster: [...roster], prompts: new Map<string, string>() };
	const find = (id: string) => state.roster.find((entry) => entry.id === id);
	return {
		state,
		listBots: vi.fn<PiApi["listBots"]>(async () =>
			state.roster.filter((entry) => entry.source !== "project"),
		),
		getBot: vi.fn<PiApi["getBot"]>(async ({ id }) => {
			const entry = find(id);
			return entry ? detailOf(entry, state.prompts.get(id)) : null;
		}),
		saveBot: vi.fn<PiApi["saveBot"]>(async (draft) => {
			const id = draft.id ?? "bot-new000000000000";
			const base = find(id) ?? bot(id, { source: "user", approval: "approved" });
			const digest = String(state.roster.length + draft.prompt.length).padStart(64, "0");
			const next: BotSummary = {
				...base,
				...draft,
				id,
				source: "user",
				schedule: draft.schedule ?? [],
				digest,
			};
			state.roster = [...state.roster.filter((entry) => entry.id !== id), next];
			state.prompts.set(id, draft.prompt);
			return detailOf(next, draft.prompt);
		}),
		copyBuiltinBot: vi.fn<PiApi["copyBuiltinBot"]>(async (id) => {
			const base = find(id) ?? bot(id);
			const next: BotSummary = { ...base, source: "user", approval: "approved", overridesBuiltin: true };
			state.roster = state.roster.map((entry) => (entry.id === id ? next : entry));
			return detailOf(next);
		}),
		deleteBot: vi.fn<PiApi["deleteBot"]>(async (id) => {
			const before = state.roster.length;
			state.roster = state.roster.filter((entry) => !(entry.id === id && entry.source === "user"));
			return state.roster.length < before;
		}),
		approveBot: vi.fn<PiApi["approveBot"]>(async ({ id }) => {
			const entry = find(id) ?? bot(id);
			const next: BotSummary = { ...entry, approval: "approved", state: "ready", issues: [] };
			state.roster = state.roster.map((item) => (item.id === id ? next : item));
			return next;
		}),
		listBotRuns: vi.fn<PiApi["listBotRuns"]>(async ({ botId, offset = 0, limit = 50 }) => {
			const all = runs[botId] ?? [];
			return { runs: all.slice(offset, offset + limit), total: all.length, offset };
		}),
		getModelPrefs: vi.fn<PiApi["getModelPrefs"]>(async () => EMPTY_PREFS),
		setSubagentModel: vi.fn<PiApi["setSubagentModel"]>(async (agent, model) => ({
			...EMPTY_PREFS,
			subagentModels: model ? { [agent]: model } : {},
		})),
		setSubagentThinking: vi.fn<PiApi["setSubagentThinking"]>(async (agent, level) => ({
			...EMPTY_PREFS,
			subagentThinking: level ? { [agent]: level } : {},
		})),
		peekSubagentMessages: vi.fn<PiApi["peekSubagentMessages"]>(async () => []),
		// T671：签名状态（缺省可用）、发频道消息、表单里的项目列表。
		getSigningStatus: vi.fn<PiApi["getSigningStatus"]>(async () => ({ state: "ok" })),
		resetSigningKey: vi.fn<PiApi["resetSigningKey"]>(async () => ({ state: "ok" })),
		postChannelMessage: vi.fn<PiApi["postChannelMessage"]>(async () => null),
		listAllSessions: vi.fn<PiApi["listAllSessions"]>(async () => []),
		getDailyDir: vi.fn<PiApi["getDailyDir"]>(async () => "/home/daily"),
	} satisfies Partial<PiApi> & { state: unknown };
}
