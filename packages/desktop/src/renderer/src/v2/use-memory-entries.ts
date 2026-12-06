import type { MemoryEntries } from "@drone/shared";
import { useCallback, useEffect, useState } from "react";
import { getPi } from "../api";

/** 统一读取指定工作区（或全局）的磁盘记忆条目，支持手动刷新与 cwd 切换隔离。 */
export function useMemoryEntries(cwd: string | null) {
	const [state, setState] = useState<{ entries: MemoryEntries | null; loadedCwd: string | null }>({
		entries: null,
		loadedCwd: null,
	});
	const [rev, setRev] = useState(0);
	const reload = useCallback(() => setRev((n) => n + 1), []);

	useEffect(() => {
		let live = true;
		const pi = getPi();
		setState((prev) => (prev.loadedCwd === cwd ? prev : { entries: null, loadedCwd: null }));
		if (typeof pi.memoryEntries !== "function") {
			setState({ entries: null, loadedCwd: cwd });
			return;
		}
		void rev;
		pi.memoryEntries(cwd ?? "")
			.then((data) => {
				if (live) setState({ entries: data, loadedCwd: cwd });
			})
			.catch(() => {
				if (live) setState({ entries: null, loadedCwd: cwd });
			});
		return () => {
			live = false;
		};
	}, [cwd, rev]);

	return {
		entries: state.loadedCwd === cwd ? state.entries : null,
		loadedCwd: state.loadedCwd,
		reload,
	};
}
