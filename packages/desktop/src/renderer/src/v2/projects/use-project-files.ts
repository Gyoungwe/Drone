import type { ProjectAgentsFile, ProjectTrustState } from "@drone/shared";
import { useCallback, useEffect, useState } from "react";
import { getPi } from "../../api";
import { useProjectTrustStore } from "../../stores/project-trust";

export const AGENTS_FILE = "AGENTS.md";

export interface TrustView {
	/** undefined = 读取中或没读到 */
	state: ProjectTrustState | undefined;
	failed: boolean;
}

/** 选中项目的信任现状：只读查询（`getProjectTrust`，不弹窗、不写盘） */
export function useProjectTrustState(cwd: string | null, skip: boolean): TrustView {
	const state = useProjectTrustStore((s) => (cwd ? s.states[cwd] : undefined));
	const [failedCwd, setFailedCwd] = useState<string | null>(null);
	useEffect(() => {
		if (!cwd || skip) return;
		let live = true;
		useProjectTrustStore
			.getState()
			.refresh(cwd)
			.then(
				() => live && setFailedCwd(null),
				() => live && setFailedCwd(cwd),
			);
		return () => {
			live = false;
		};
	}, [cwd, skip]);
	return { state, failed: !state && failedCwd === cwd };
}

export type AgentsFileState =
	| { status: "loading" }
	| { status: "untrusted" }
	| { status: "missing" }
	| { status: "tooLarge" }
	| { status: "error"; error: string }
	| { status: "ok"; text: string };

export function agentsStateOf(file: ProjectAgentsFile): AgentsFileState {
	if (!file.trusted) return { status: "untrusted" };
	if (file.tooLarge) return { status: "tooLarge" };
	return file.exists ? { status: "ok", text: file.text } : { status: "missing" };
}

export interface AgentsFileView {
	state: AgentsFileState;
	/** 保存成功后用写后回读的结果替换 */
	replace: (file: ProjectAgentsFile) => void;
}

/**
 * 项目根目录的 AGENTS.md（负责人定：课题研究口径就用它）。经后端 `projectSpace.readProjectAgents` 读：
 * 只限已登记项目，未信任时后端不读盘（这里显示只读提示）；信任状态变了重读。
 */
export function useAgentsFile(cwd: string | null, trusted: boolean | undefined): AgentsFileView {
	const [loaded, setLoaded] = useState<{ cwd: string; state: AgentsFileState } | null>(null);
	// biome-ignore lint/correctness/useExhaustiveDependencies: 信任状态变了要重读（未信任时后端不读盘），trusted 是重读触发条件
	useEffect(() => {
		if (!cwd) return;
		let live = true;
		getPi()
			.readProjectAgents(cwd)
			.then(
				(file) => live && setLoaded({ cwd, state: agentsStateOf(file) }),
				(error: unknown) =>
					live &&
					setLoaded({ cwd, state: { status: "error", error: String((error as Error)?.message ?? error) } }),
			);
		return () => {
			live = false;
		};
	}, [cwd, trusted]);
	const replace = useCallback(
		(file: ProjectAgentsFile) => cwd && setLoaded({ cwd, state: agentsStateOf(file) }),
		[cwd],
	);
	const state = loaded && loaded.cwd === cwd ? loaded.state : ({ status: "loading" } as const);
	return { state, replace };
}
