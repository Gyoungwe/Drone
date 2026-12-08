import {
	type AskRequest,
	type AskResponse,
	isInlineAsk,
	type PendingPromptsSnapshot,
	type TrustRequest,
} from "@drone/shared";
import {
	type Dispatch,
	type MutableRefObject,
	type SetStateAction,
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { getPi } from "../api";
import { useAskCountsStore } from "../stores/ask-counts";
import { useTranscriptStore } from "../stores/transcript";
import { useAttentionBadge } from "./use-run-attention";
import { useSessionEventBridge } from "./use-session-event-bridge";

function appendUniqueById<T extends { id: string }>(current: T[], additions: T[]): T[] {
	if (additions.length === 0) return current;
	const seen = new Set(current.map((item) => item.id));
	const fresh = additions.filter((item) => !seen.has(item.id));
	return fresh.length > 0 ? [...current, ...fresh] : current;
}

function applyPendingSnapshot(
	snapshot: PendingPromptsSnapshot,
	resolvedPermIds: ReadonlySet<string>,
	resolvedAskIds: ReadonlySet<string>,
	resolvedTrustIds: ReadonlySet<string>,
	askReceivedAt: MutableRefObject<Map<string, number>>,
	setAskRequests: Dispatch<SetStateAction<AskRequest[]>>,
	setTrustRequests: Dispatch<SetStateAction<TrustRequest[]>>,
): void {
	const transcript = useTranscriptStore.getState();
	for (const perm of snapshot.permissions ?? []) {
		if (!resolvedPermIds.has(perm.id)) transcript.addPermission(perm.sessionId, perm);
	}
	const pendingAsks = (snapshot.asks ?? []).filter((req) => !resolvedAskIds.has(req.id));
	if (pendingAsks.length > 0) {
		const now = Date.now();
		for (const req of pendingAsks) {
			if (!askReceivedAt.current.has(req.id)) askReceivedAt.current.set(req.id, now);
		}
		setAskRequests((current) => appendUniqueById(current, pendingAsks));
	}
	const pendingTrusts = (snapshot.trusts ?? []).filter((req) => !resolvedTrustIds.has(req.id));
	if (pendingTrusts.length > 0) {
		setTrustRequests((current) => appendUniqueById(current, pendingTrusts));
	}
}

function watchLocalPermissionRemovals(resolvedPermIds: Set<string>): () => void {
	return useTranscriptStore.subscribe((state, prevState) => {
		for (const [sessionId, prevEntry] of Object.entries(prevState.bySession)) {
			if (prevEntry.pendingPermissions.length === 0) continue;
			const nextIds = new Set((state.bySession[sessionId]?.pendingPermissions ?? []).map((item) => item.id));
			for (const perm of prevEntry.pendingPermissions) {
				if (!nextIds.has(perm.id)) resolvedPermIds.add(perm.id);
			}
		}
	});
}

function useAskSubscriptionAndHydration(
	resolvedAskIds: MutableRefObject<Set<string>>,
	resolvedTrustIds: MutableRefObject<Set<string>>,
	askReceivedAt: MutableRefObject<Map<string, number>>,
	setAskRequests: Dispatch<SetStateAction<AskRequest[]>>,
	setTrustRequests: Dispatch<SetStateAction<TrustRequest[]>>,
): void {
	useEffect(() => {
		let cancelled = false;
		const resolvedPermIds = new Set<string>();
		const pi = getPi();
		const stopRequests = pi.onAskRequest((request) => {
			setAskRequests((current) => appendUniqueById(current, [request]));
			if (!askReceivedAt.current.has(request.id)) askReceivedAt.current.set(request.id, Date.now());
		});
		const stopResolved = pi.onAskResolved((result) => {
			resolvedAskIds.current.add(result.requestId);
			setAskRequests((current) =>
				current.filter((item) => item.id !== result.requestId || item.sessionId !== result.sessionId),
			);
			askReceivedAt.current.delete(result.requestId);
		});
		const stopPermResolved = pi.onPermissionResolved?.((result) => resolvedPermIds.add(result.requestId));
		let stopStoreWatch: (() => void) | undefined;
		if (typeof pi.listPendingPrompts === "function") {
			stopStoreWatch = watchLocalPermissionRemovals(resolvedPermIds);
			void pi
				.listPendingPrompts()
				.then((snapshot) => {
					if (cancelled || !snapshot) return;
					applyPendingSnapshot(
						snapshot,
						resolvedPermIds,
						resolvedAskIds.current,
						resolvedTrustIds.current,
						askReceivedAt,
						setAskRequests,
						setTrustRequests,
					);
				})
				.catch((error: unknown) =>
					console.warn("[confirm-requests] failed to hydrate pending prompts:", error),
				)
				.finally(() => {
					stopStoreWatch?.();
					stopStoreWatch = undefined;
				});
		}
		return () => {
			cancelled = true;
			stopStoreWatch?.();
			stopRequests();
			stopResolved();
			stopPermResolved?.();
		};
	}, [resolvedAskIds, resolvedTrustIds, askReceivedAt, setAskRequests, setTrustRequests]);
}

/**
 * 确认请求（问询 + 信任）的订阅与应答，新旧外壳共用：
 * 事件桥（含信任请求）+ ask 请求/撤销订阅 + 重载挂起项回补 + 徽标与计数同步。
 * 简单问询走内联卡（inlineAsk），复杂题走 AskDialog 抽屉（drawerAsks）。
 */
export function useConfirmRequests(activeSessionId: string | null) {
	const [trustRequests, setTrustRequests] = useState<TrustRequest[]>([]);
	const [askRequests, setAskRequests] = useState<AskRequest[]>([]);
	const askReceivedAt = useRef(new Map<string, number>());
	const resolvedAskIds = useRef(new Set<string>());
	const resolvedTrustIds = useRef(new Set<string>());
	const inlineAsk = askRequests.find((r) => r.sessionId === activeSessionId && isInlineAsk(r));
	const sessionAsks = askRequests.filter((r) => r.sessionId === activeSessionId).length;
	useAttentionBadge(askRequests.length);
	useEffect(() => useAskCountsStore.getState().setFromRequests(askRequests), [askRequests]);
	const drawerAsks = useMemo(() => askRequests.filter((r) => !isInlineAsk(r)), [askRequests]);

	const pushTrustRequest = useCallback((req: TrustRequest) => {
		setTrustRequests((prev) => appendUniqueById(prev, [req]));
	}, []);
	useSessionEventBridge({ onTrustRequest: pushTrustRequest });
	useAskSubscriptionAndHydration(
		resolvedAskIds,
		resolvedTrustIds,
		askReceivedAt,
		setAskRequests,
		setTrustRequests,
	);

	const respondAsk = async (requestId: string, response: AskResponse) => {
		const accepted = await getPi().respondAsk(requestId, response);
		if (!accepted)
			throw new Error("This question is no longer pending. Please retry the action that opened it.");
		resolvedAskIds.current.add(requestId);
		setAskRequests((current) => current.filter((request) => request.id !== requestId));
	};
	const respondTrust = (requestId: string, optionIndex: number) => {
		resolvedTrustIds.current.add(requestId);
		void getPi().respondTrust(requestId, optionIndex);
		setTrustRequests((prev) => prev.filter((req) => req.id !== requestId));
	};
	const askReceivedTime = (id: string) => askReceivedAt.current.get(id) ?? Date.now();
	return { inlineAsk, drawerAsks, sessionAsks, trustRequests, respondAsk, respondTrust, askReceivedTime };
}
