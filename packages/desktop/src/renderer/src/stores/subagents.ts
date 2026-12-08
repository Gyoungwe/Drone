import type { SubagentPanelRun } from "@drone/shared";
import { useMemo } from "react";
import { create } from "zustand";

/** 「查看审批」→ 审批坞滚入视野并闪一下（ApprovalDock 监听） */
export const APPROVAL_FOCUS_EVENT = "pi:approval-focus";

interface SubagentsState {
	/** runId → 运行记录（后端 `subagent_run` 事件整条覆盖） */
	runsBySession: Record<string, Record<string, SubagentPanelRun>>;
	/** 审批坞「查看该运行」→ 面板高亮的 runId（面板消费后清除） */
	focusRunId: string | null;

	applyRun: (sessionId: string, run: SubagentPanelRun) => void;
	focusRun: (runId: string | null) => void;
	clearSession: (sessionId: string) => void;
}

const EMPTY_RUNS: Record<string, SubagentPanelRun> = {};

export const useSubagentsStore = create<SubagentsState>((set) => ({
	runsBySession: {},
	focusRunId: null,

	applyRun: (sessionId, run) =>
		set((state) => ({
			runsBySession: {
				...state.runsBySession,
				[sessionId]: { ...(state.runsBySession[sessionId] ?? EMPTY_RUNS), [run.runId]: run },
			},
		})),

	focusRun: (runId) => set({ focusRunId: runId }),
	clearSession: (sessionId) =>
		set((state) => {
			if (!(sessionId in state.runsBySession)) return state;
			const next = { ...state.runsBySession };
			delete next[sessionId];
			return { runsBySession: next };
		}),
}));

/** 审批请求 → 归因的面板运行（审批坞来源胶囊 / 「查看该运行」） */
export function findRunForApproval(
	runs: readonly SubagentPanelRun[],
	requestId: string,
): SubagentPanelRun | undefined {
	return runs.find((run) => run.pendingApprovalIds.includes(requestId));
}

/** 审批坞用：某个审批请求归因到的面板运行（无则 undefined） */
export function useApprovalRun(
	sessionId: string | null,
	requestId: string | null,
): SubagentPanelRun | undefined {
	const runsRecord = useSubagentsStore((s) => (sessionId ? s.runsBySession[sessionId] : undefined));
	return useMemo(() => {
		if (!runsRecord || !requestId) return undefined;
		return findRunForApproval(Object.values(runsRecord), requestId);
	}, [runsRecord, requestId]);
}
