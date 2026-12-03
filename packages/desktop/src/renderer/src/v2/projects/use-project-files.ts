import type { ProjectTrustState } from "@drone/shared";
import { useEffect, useState } from "react";
import { getPi } from "../../api";
import { useProjectTrustStore } from "../../stores/project-trust";
import { isMissingFile } from "./project-model";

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
	| { status: "trustUnknown" }
	| { status: "untrusted" }
	| { status: "loading" }
	| { status: "missing" }
	| { status: "error"; error: string }
	| { status: "ok"; text: string; truncated: boolean };

/**
 * 项目根目录的 AGENTS.md（负责人定：课题研究口径就用它）。只在项目已信任时读，限定在项目目录内
 * （`previewFile(name, cwd, true)`）；文件不存在 = missing，别的失败如实显示。宿主没有写项目文件的接口，所以只读。
 */
export function useAgentsFile(cwd: string | null, view: TrustView): AgentsFileState {
	const trust = view.state;
	const trusted = trust?.trusted === true;
	const [state, setState] = useState<AgentsFileState>({ status: "loading" });
	useEffect(() => {
		if (!cwd || !trusted) return;
		setState({ status: "loading" });
		let live = true;
		getPi()
			.previewFile(AGENTS_FILE, cwd, true)
			.then(
				(file) =>
					live && setState({ status: "ok", text: file.text ?? "", truncated: Boolean(file.truncated) }),
				(error: unknown) => {
					if (!live) return;
					setState(
						isMissingFile(error)
							? { status: "missing" }
							: { status: "error", error: String((error as Error)?.message ?? error) },
					);
				},
			);
		return () => {
			live = false;
		};
	}, [cwd, trusted]);
	if (!trust) return view.failed ? { status: "trustUnknown" } : { status: "loading" };
	if (!trusted) return { status: "untrusted" };
	return state;
}
