import type { HostEnvironment } from "@drone/shared";
import { useCallback, useEffect, useState } from "react";
import { getPi } from "../../api";

export interface LocalEnv {
	env: HostEnvironment | null;
	loading: boolean;
	error: string | null;
	/** 重新探测本机（检测连通按钮）；返回是否成功 */
	refresh: () => Promise<boolean>;
}

/** 本机负载与工具链：进页面探测一次，之后按需刷新（与旧主机页同一个 pi.hostEnvironment） */
export function useLocalEnv(): LocalEnv {
	const [env, setEnv] = useState<HostEnvironment | null>(null);
	const [loading, setLoading] = useState(true);
	const [error, setError] = useState<string | null>(null);
	const refresh = useCallback(async () => {
		setLoading(true);
		try {
			setEnv(await getPi().hostEnvironment());
			setError(null);
			return true;
		} catch (reason) {
			setError(reason instanceof Error ? reason.message : String(reason));
			return false;
		} finally {
			setLoading(false);
		}
	}, []);
	useEffect(() => {
		void refresh();
	}, [refresh]);
	return { env, loading, error, refresh };
}
