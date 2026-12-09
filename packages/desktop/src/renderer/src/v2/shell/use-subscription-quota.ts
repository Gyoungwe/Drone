import type { SubscriptionQuotaSnapshot } from "@drone/shared";
import { useCallback, useEffect, useRef, useState } from "react";
import { getPi } from "../../api";

const DEFAULT_INITIAL_DELAY_MS = 2_000;
const DEFAULT_POLL_INTERVAL_MS = 10 * 60 * 1000;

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

/**
 * 订阅额度防重叠轮询 Hook：
 * 启动延迟 2s 静默首拉，随后每 10 分钟链式 setTimeout 刷新（仅窗口可见时触发）。
 */
export function useSubscriptionQuota(options: UseSubscriptionQuotaOptions = {}): UseSubscriptionQuotaResult {
	const enabled = options.enabled ?? true;
	const initialDelayMs = options.initialDelayMs ?? DEFAULT_INITIAL_DELAY_MS;
	const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;

	const [snapshot, setSnapshot] = useState<SubscriptionQuotaSnapshot | null>(null);
	const [loading, setLoading] = useState(false);
	const mountedRef = useRef(true);
	const inFlightRef = useRef(false);
	const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const lastFetchedAtRef = useRef(0);

	const clearTimer = useCallback(() => {
		if (timerRef.current !== null) {
			clearTimeout(timerRef.current);
			timerRef.current = null;
		}
	}, []);

	const fetchQuota = useCallback(async (force: boolean): Promise<void> => {
		const pi = getPi();
		if (typeof pi?.getSubscriptionQuota !== "function") return;
		if (inFlightRef.current && !force) return;
		inFlightRef.current = true;
		if (mountedRef.current) setLoading(true);
		try {
			const next = await pi.getSubscriptionQuota(force ? { force: true } : undefined);
			if (mountedRef.current) {
				setSnapshot(next);
				lastFetchedAtRef.current = Date.now();
			}
		} catch {
			// 静默容错：保留上次快照，不打断桌面状态栏
		} finally {
			inFlightRef.current = false;
			if (mountedRef.current) setLoading(false);
		}
	}, []);

	useEffect(() => {
		mountedRef.current = true;
		if (!enabled)
			return () => {
				mountedRef.current = false;
			};

		const scheduleNext = (delayMs: number) => {
			clearTimer();
			timerRef.current = setTimeout(() => {
				if (!mountedRef.current) return;
				if (document.visibilityState !== "visible") {
					scheduleNext(pollIntervalMs);
					return;
				}
				void fetchQuota(false).finally(() => {
					if (mountedRef.current) scheduleNext(pollIntervalMs);
				});
			}, delayMs);
		};

		const onVisibilityChange = () => {
			if (!mountedRef.current || document.visibilityState !== "visible") return;
			if (Date.now() - lastFetchedAtRef.current >= pollIntervalMs) {
				clearTimer();
				void fetchQuota(false).finally(() => {
					if (mountedRef.current) scheduleNext(pollIntervalMs);
				});
			}
		};

		scheduleNext(initialDelayMs);
		document.addEventListener("visibilitychange", onVisibilityChange);
		return () => {
			mountedRef.current = false;
			clearTimer();
			document.removeEventListener("visibilitychange", onVisibilityChange);
		};
	}, [enabled, initialDelayMs, pollIntervalMs, clearTimer, fetchQuota]);

	const refresh = useCallback(async () => {
		await fetchQuota(true);
	}, [fetchQuota]);

	return { snapshot, loading, refresh };
}
