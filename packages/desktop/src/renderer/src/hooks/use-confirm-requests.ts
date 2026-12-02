import { type AskRequest, type AskResponse, isInlineAsk, type TrustRequest } from "@drone/shared";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { getPi } from "../api";
import { useAskCountsStore } from "../stores/ask-counts";
import { useAttentionBadge } from "./use-run-attention";
import { useSessionEventBridge } from "./use-session-event-bridge";

/**
 * 确认请求（问询 + 信任）的订阅与应答，新旧外壳共用：
 * 事件桥（含信任请求）+ ask 请求/撤销订阅 + 徽标与计数同步。
 * 简单问询走内联卡（inlineAsk），复杂题走 AskDialog 抽屉（drawerAsks）。
 */
export function useConfirmRequests(activeSessionId: string | null) {
	const [trustRequests, setTrustRequests] = useState<TrustRequest[]>([]);
	const [askRequests, setAskRequests] = useState<AskRequest[]>([]);
	const askReceivedAt = useRef(new Map<string, number>());
	const inlineAsk = askRequests.find((r) => r.sessionId === activeSessionId && isInlineAsk(r));
	const sessionAsks = askRequests.filter((r) => r.sessionId === activeSessionId).length;
	useAttentionBadge(askRequests.length);
	useEffect(() => useAskCountsStore.getState().setFromRequests(askRequests), [askRequests]);
	const drawerAsks = useMemo(() => askRequests.filter((r) => !isInlineAsk(r)), [askRequests]);

	// 事件桥：conflator 装配 + 事件/权限/信任订阅（回调稳定引用，桥只订阅一次不重挂）
	const pushTrustRequest = useCallback((req: TrustRequest) => {
		setTrustRequests((prev) => [...prev, req]);
	}, []);
	useSessionEventBridge({ onTrustRequest: pushTrustRequest });

	useEffect(() => {
		const stopRequests = getPi().onAskRequest((request) => {
			setAskRequests((current) =>
				current.some((item) => item.id === request.id) ? current : [...current, request],
			);
			askReceivedAt.current.set(request.id, Date.now());
		});
		const stopResolved = getPi().onAskResolved((result) => {
			setAskRequests((current) =>
				current.filter((item) => item.id !== result.requestId || item.sessionId !== result.sessionId),
			);
			askReceivedAt.current.delete(result.requestId);
		});
		return () => {
			stopRequests();
			stopResolved();
		};
	}, []);

	const respondAsk = async (requestId: string, response: AskResponse) => {
		const accepted = await getPi().respondAsk(requestId, response);
		if (!accepted)
			throw new Error("This question is no longer pending. Please retry the action that opened it.");
		setAskRequests((current) => current.filter((request) => request.id !== requestId));
	};

	const respondTrust = (requestId: string, optionIndex: number) => {
		void getPi().respondTrust(requestId, optionIndex);
		setTrustRequests((prev) => prev.filter((req) => req.id !== requestId));
	};

	const askReceivedTime = (id: string) => askReceivedAt.current.get(id) ?? Date.now();

	return { inlineAsk, drawerAsks, sessionAsks, trustRequests, respondAsk, respondTrust, askReceivedTime };
}
