import type { SubscriptionQuotaSnapshot } from "@drone/shared";
import { useCallback, useEffect, useRef, useState } from "react";
import { getPi } from "../../api";

const DEFAULT_INITIAL_DELAY_MS = 2_000;
const DEFAULT_POLL_INTERVAL_MS = 10 * 60 * 1000;
const EMPTY_RETRY_DELAY_MS = 30_000;

type QuotaFetchOutcome = "ok" | "empty" | "error" | "skipped";

export interface UseSubscriptionQuotaOptions {
	readonly enabled?: boolean;
	readonly initialDelayMs?: number;
	readonly pollIntervalMs?: number;
}

export interface UseSubscriptionQuotaResult {
	readonly snapshot: SubscriptionQuotaSnapshot | null;
	readonly loading: boolean;
	readonly refresh: () => Promise<void>;
}

function isQuotaSnapshot(value: unknown): value is SubscriptionQuotaSnapshot {
	return (
		typeof value === "object" &&
		value !== null &&
		Array.isArray((value as SubscriptionQuotaSnapshot).providers)
	);
}

function startQuotaPolling(opts: {
	activeRef: { current: boolean };
	lastFetchedAtRef: { current: number };
	retriedEmptyRef: { current: boolean };
	initialDelayMs: number;
	pollIntervalMs: number;
	clearTimer: () => void;
	setTimer: (t: ReturnType<typeof setTimeout>) => void;
	fetchQuota: (force: boolean) => Promise<QuotaFetchOutcome>;
}): () => void {
	const {
		activeRef,
		lastFetchedAtRef,
		retriedEmptyRef,
		initialDelayMs,
		pollIntervalMs,
		clearTimer,
		setTimer,
		fetchQuota,
	} = opts;
	const nextDelayFor = (outcome: QuotaFetchOutcome): number => {
		if (outcome === "ok") {
			retriedEmptyRef.current = false;
			return pollIntervalMs;
		}
		if ((outcome === "empty" || outcome === "error") && !retriedEmptyRef.current) {
			retriedEmptyRef.current = true;
			return Math.min(EMPTY_RETRY_DELAY_MS, pollIntervalMs);
		}
		return pollIntervalMs;
	};
	const scheduleNext = (delayMs: number) => {
		clearTimer();
		setTimer(
			setTimeout(() => {
				if (!activeRef.current) return;
				if (document.visibilityState !== "visible") {
					scheduleNext(pollIntervalMs);
					return;
				}
				void fetchQuota(false).then((outcome) => {
					if (activeRef.current) scheduleNext(nextDelayFor(outcome));
				});
			}, delayMs),
		);
	};
	const onVisibilityChange = () => {
		if (!activeRef.current || document.visibilityState !== "visible") return;
		if (Date.now() - lastFetchedAtRef.current >= pollIntervalMs) {
			clearTimer();
			void fetchQuota(false).then((outcome) => {
				if (activeRef.current) scheduleNext(nextDelayFor(outcome));
			});
		}
	};
	scheduleNext(initialDelayMs);
	document.addEventListener("visibilitychange", onVisibilityChange);
	return () => {
		activeRef.current = false;
		clearTimer();
		document.removeEventListener("visibilitychange", onVisibilityChange);
	};
}

/**
 * 订阅额度防重叠轮询 Hook：
 * 启动延迟 2s 静默首拉，随后每 10 分钟链式 setTimeout 刷新（仅窗口可见时触发）；
 * 首拉遇冷启动空结果或失败时 30s 后做一次退避自愈重试。
 */
export function useSubscriptionQuota(options: UseSubscriptionQuotaOptions = {}): UseSubscriptionQuotaResult {
	const enabled = options.enabled ?? true;
	const initialDelayMs = options.initialDelayMs ?? DEFAULT_INITIAL_DELAY_MS;
	const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;

	const [snapshot, setSnapshot] = useState<SubscriptionQuotaSnapshot | null>(null);
	const [loading, setLoading] = useState(false);
	const activeRef = useRef(enabled);
	const inFlightRef = useRef(false);
	const reqSeqRef = useRef(0);
	const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const lastFetchedAtRef = useRef(0);
	const retriedEmptyRef = useRef(false);

	const clearTimer = useCallback(() => {
		if (timerRef.current !== null) {
			clearTimeout(timerRef.current);
			timerRef.current = null;
		}
	}, []);

	const fetchQuota = useCallback(async (force: boolean): Promise<QuotaFetchOutcome> => {
		const pi = getPi();
		if (typeof pi?.getSubscriptionQuota !== "function" || !activeRef.current) return "skipped";
		if (inFlightRef.current && !force) return "skipped";
		const seq = ++reqSeqRef.current;
		inFlightRef.current = true;
		setLoading(true);
		try {
			const next = force ? await pi.getSubscriptionQuota({ force: true }) : await pi.getSubscriptionQuota();
			if (!isQuotaSnapshot(next)) return "error";
			if (activeRef.current && seq === reqSeqRef.current) {
				setSnapshot(next);
				lastFetchedAtRef.current = Date.now();
			}
			return next.providers.length > 0 ? "ok" : "empty";
		} catch {
			// 静默容错：保留上次快照，不打断桌面状态栏
			return "error";
		} finally {
			if (seq === reqSeqRef.current) {
				inFlightRef.current = false;
				if (activeRef.current) setLoading(false);
			}
		}
	}, []);

	useEffect(() => {
		activeRef.current = enabled;
		retriedEmptyRef.current = false;
		if (!enabled) {
			clearTimer();
			inFlightRef.current = false;
			setLoading(false);
			return () => {
				activeRef.current = false;
			};
		}
		return startQuotaPolling({
			activeRef,
			lastFetchedAtRef,
			retriedEmptyRef,
			initialDelayMs,
			pollIntervalMs,
			clearTimer,
			setTimer: (t) => {
				timerRef.current = t;
			},
			fetchQuota,
		});
	}, [enabled, initialDelayMs, pollIntervalMs, clearTimer, fetchQuota]);

	const refresh = useCallback(async () => {
		await fetchQuota(true);
	}, [fetchQuota]);

	return { snapshot, loading, refresh };
}
