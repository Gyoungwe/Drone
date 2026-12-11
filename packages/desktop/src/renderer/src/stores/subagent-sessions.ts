import type { PromptReceipt, SessionMeta, SubagentLifecycleEvent, SubagentRunUi } from "@drone/shared";
import { mergeSubagentLifecycleUpdate, messagesToUIMessages } from "@drone/shared";
import { create } from "zustand";
import { getPi } from "../api";
import { formatErrorMessage } from "../lib/format";
import { useTranscriptStore } from "./transcript";
import { useUiStore } from "./ui";

export interface ActiveSubagentView {
	parentSessionId: string;
	childSessionId: string;
	runId?: string;
	botName: string;
	run?: SubagentRunUi;
}

interface SubagentSessionsState {
	/** parentSessionId -> lifecycle-projected SubagentRunUi[] */
	lifecycleByParent: Record<string, SubagentRunUi[]>;
	/** Currently open inline subagent main view (attached to active parent session) */
	activeView: ActiveSubagentView | null;
	/** Resolved SessionMeta returned by host openSubagentSession */
	sessionMetaById: Record<string, SessionMeta>;
	/** Child session ID currently being opened/hydrated */
	loadingChildId: string | null;
	/** Last open/load error for the active child view */
	loadError: string | null;
	/** Monotonic sequence guarding async open/hydration against A->B->A and close races */
	openSeq: number;

	applyLifecycle: (event: SubagentLifecycleEvent) => void;
	openChildView: (target: ActiveSubagentView) => Promise<void>;
	closeChildView: () => void;
	sendMessage: (
		text: string,
		mode: "steer" | "followUp",
		target?: { childSessionId: string; parentSessionId: string },
	) => Promise<PromptReceipt>;
	stopChild: (target?: { childSessionId: string; parentSessionId: string }) => Promise<void>;
	clearParent: (parentSessionId: string) => void;
}

const EMPTY_RUNS: SubagentRunUi[] = [];

export function mergeOneRun(base: SubagentRunUi, live: SubagentRunUi): SubagentRunUi {
	if (base.revision !== undefined && live.revision !== undefined && base.revision > live.revision) {
		return base;
	}
	const nextLifecycle = live.lifecycleState ?? base.lifecycleState;
	return {
		...base,
		...live,
		key: base.key,
		outcome: nextLifecycle === "running" ? undefined : (live.outcome ?? base.outcome),
		needsInputReason:
			nextLifecycle === "blocked" ? (live.needsInputReason ?? base.needsInputReason) : undefined,
		...(base.task && !live.task ? { task: base.task } : {}),
		...(base.brief && !live.brief ? { brief: base.brief } : {}),
		...(base.reviewFiles && !live.reviewFiles ? { reviewFiles: base.reviewFiles } : {}),
		...(base.recentActivities && !live.recentActivities ? { recentActivities: base.recentActivities } : {}),
		...(base.currentAction && !live.currentAction ? { currentAction: base.currentAction } : {}),
		...(base.stepCount != null && live.stepCount == null ? { stepCount: base.stepCount } : {}),
		...(base.startedAt != null && live.startedAt == null ? { startedAt: base.startedAt } : {}),
	};
}

/** Merge card/pill runs with live `subagent_lifecycle` projections by runId/childSessionId. */
export function mergeRunsWithLifecycle(
	runs: readonly SubagentRunUi[],
	lifecycleRuns: readonly SubagentRunUi[],
	opts?: { includeUnmatched?: boolean },
): SubagentRunUi[] {
	if (lifecycleRuns.length === 0) return [...runs];
	const matchedLifecycle = new Set<number>();
	const merged = runs.map((run) => {
		const idx = lifecycleRuns.findIndex((live) => {
			if (run.runId && live.runId === run.runId) return true;
			const runChild = run.childSessionId ?? run.sessionId;
			const liveChild = live.childSessionId ?? live.sessionId;
			return Boolean(runChild && liveChild && runChild === liveChild);
		});
		if (idx < 0) return run;
		matchedLifecycle.add(idx);
		const live = lifecycleRuns[idx];
		return live ? mergeOneRun(run, live) : run;
	});
	if (!opts?.includeUnmatched) return merged;
	lifecycleRuns.forEach((live, idx) => {
		if (!matchedLifecycle.has(idx)) merged.push(live);
	});
	return merged;
}

function isTranscriptLive(childSessionId: string): boolean {
	const existing = useTranscriptStore.getState().bySession[childSessionId];
	return Boolean(
		existing && (existing.streaming !== null || (existing.agentActive && existing.messages.length > 0)),
	);
}

async function hydrateChildTranscript(
	childSessionId: string,
	meta: SessionMeta,
	shouldMarkRunning: boolean,
	isCurrent: () => boolean,
): Promise<void> {
	const pi = getPi();
	const alreadyLive = isTranscriptLive(childSessionId);
	const [history, pendingQueue, followUpQueue] = await Promise.all([
		alreadyLive ? Promise.resolve(null) : pi.getSessionMessages(childSessionId),
		typeof pi.getPendingQueue === "function"
			? pi.getPendingQueue(childSessionId).catch(() => null)
			: Promise.resolve(null),
		typeof pi.getFollowUpMessages === "function"
			? pi.getFollowUpMessages(childSessionId).catch(() => null)
			: Promise.resolve(null),
	]);
	if (!isCurrent()) return;
	const store = useTranscriptStore.getState();
	// Guard against wiping live streaming deltas that arrived while getSessionMessages was in flight.
	if (history && !isTranscriptLive(childSessionId)) {
		store.loadHistory(childSessionId, messagesToUIMessages(history));
		if (meta.active && !meta.readOnly && shouldMarkRunning) store.markAgentActive(childSessionId, true);
	}
	if (Array.isArray(pendingQueue)) store.setPendingMessages(childSessionId, pendingQueue);
	else if (Array.isArray(followUpQueue)) store.setFollowUpQueue(childSessionId, followUpQueue);
}

function applyLifecycleToState(
	state: SubagentSessionsState,
	event: SubagentLifecycleEvent,
): Partial<SubagentSessionsState> | SubagentSessionsState {
	const prevList = state.lifecycleByParent[event.parentSessionId] ?? EMPTY_RUNS;
	const nextList = mergeSubagentLifecycleUpdate(prevList, event);
	if (nextList === prevList) return state;
	const activeView = state.activeView;
	const matchesActive =
		activeView &&
		(activeView.childSessionId === event.childSessionId ||
			(activeView.runId && activeView.runId === event.runId));
	const updatedRun = nextList.find((r) => r.runId === event.runId);
	const existingMeta = state.sessionMetaById[event.childSessionId];
	const nextMeta =
		existingMeta && !event.resumable && !existingMeta.readOnly
			? { ...state.sessionMetaById, [event.childSessionId]: { ...existingMeta, readOnly: true } }
			: state.sessionMetaById;
	return {
		lifecycleByParent: {
			...state.lifecycleByParent,
			[event.parentSessionId]: nextList,
		},
		sessionMetaById: nextMeta,
		...(matchesActive && updatedRun
			? {
					activeView: {
						...activeView,
						childSessionId: event.childSessionId,
						botName: event.botName || activeView.botName,
						run: activeView.run ? mergeOneRun(activeView.run, updatedRun) : updatedRun,
					},
				}
			: {}),
	};
}

function clearParentFromState(
	state: SubagentSessionsState,
	parentSessionId: string,
): Partial<SubagentSessionsState> | SubagentSessionsState {
	const hasLifecycle = parentSessionId in state.lifecycleByParent;
	const closeActive = state.activeView?.parentSessionId === parentSessionId;
	const hasMeta = Object.values(state.sessionMetaById).some((m) => m.parentSessionId === parentSessionId);
	if (!hasLifecycle && !closeActive && !hasMeta) return state;
	const nextLifecycle = { ...state.lifecycleByParent };
	delete nextLifecycle[parentSessionId];
	const nextMeta = hasMeta
		? Object.fromEntries(
				Object.entries(state.sessionMetaById).filter(([, m]) => m.parentSessionId !== parentSessionId),
			)
		: state.sessionMetaById;
	return {
		lifecycleByParent: nextLifecycle,
		sessionMetaById: nextMeta,
		...(closeActive
			? { activeView: null, loadingChildId: null, loadError: null, openSeq: state.openSeq + 1 }
			: {}),
	};
}

function markChildStoppedInState(
	state: SubagentSessionsState,
	childSessionId: string,
): Partial<SubagentSessionsState> {
	const existingMeta = state.sessionMetaById[childSessionId];
	const sessionMetaById = existingMeta
		? { ...state.sessionMetaById, [childSessionId]: { ...existingMeta, readOnly: true } }
		: state.sessionMetaById;
	const activeView =
		state.activeView?.childSessionId === childSessionId
			? {
					...state.activeView,
					run: state.activeView.run ? { ...state.activeView.run, resumable: false } : state.activeView.run,
				}
			: state.activeView;
	return { sessionMetaById, activeView };
}

export const useSubagentSessionsStore = create<SubagentSessionsState>((set, get) => ({
	lifecycleByParent: {},
	activeView: null,
	sessionMetaById: {},
	loadingChildId: null,
	loadError: null,
	openSeq: 0,

	applyLifecycle: (event) => set((state) => applyLifecycleToState(state, event)),

	openChildView: async (target) => {
		const seq = get().openSeq + 1;
		useUiStore.getState().clearResourcePreview();
		set({ activeView: target, loadingChildId: target.childSessionId, loadError: null, openSeq: seq });
		const isCurrent = () =>
			get().openSeq === seq && get().activeView?.childSessionId === target.childSessionId;
		try {
			const meta = await getPi().openSubagentSession(target.childSessionId);
			if (!isCurrent()) return;
			set((state) => ({ sessionMetaById: { ...state.sessionMetaById, [meta.sessionId]: meta } }));
			const shouldMarkRunning = target.run?.lifecycleState
				? target.run.lifecycleState === "running"
				: !target.run?.outcome && target.run?.status === "running";
			await hydrateChildTranscript(meta.sessionId, meta, shouldMarkRunning, isCurrent);
			if (!isCurrent()) return;
			set({ loadingChildId: null, loadError: null });
		} catch (error) {
			if (!isCurrent()) return;
			set({ loadingChildId: null, loadError: formatErrorMessage(error) });
		}
	},

	closeChildView: () => {
		if (get().activeView) useUiStore.getState().clearResourcePreview();
		set((state) => ({
			activeView: null,
			loadingChildId: null,
			loadError: null,
			openSeq: state.openSeq + 1,
		}));
	},

	sendMessage: async (text, mode, target) => {
		const view = target ?? get().activeView;
		if (!view) throw new Error("No active subagent session");
		const trimmed = text.trim();
		if (!trimmed) throw new Error("Message cannot be empty");
		return getPi().sendSubagentMessage(view.childSessionId, view.parentSessionId, trimmed, mode);
	},

	stopChild: async (target) => {
		const view = target ?? get().activeView;
		if (!view) return;
		await getPi().stopSubagentSession(view.childSessionId, view.parentSessionId);
		set((state) => markChildStoppedInState(state, view.childSessionId));
	},

	clearParent: (parentSessionId) => set((state) => clearParentFromState(state, parentSessionId)),
}));

export function selectParentLifecycleRuns(
	state: Pick<SubagentSessionsState, "lifecycleByParent">,
	parentSessionId: string | null,
): readonly SubagentRunUi[] {
	if (!parentSessionId) return EMPTY_RUNS;
	return state.lifecycleByParent[parentSessionId] ?? EMPTY_RUNS;
}
