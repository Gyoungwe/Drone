import type {
	KnowledgeReadRequest,
	VaultGraphView,
	VaultNoteReadView,
	VaultOverviewView,
	VaultRecentView,
} from "@drone/shared";
import { type Dispatch, type SetStateAction, useCallback, useEffect, useRef, useState } from "react";
import { getPi } from "../../api";
import { stripIpcErrorPrefix } from "../../lib/format";
import { useSessionsStore } from "../../stores/sessions";
import type { KbData } from "./types";
import { EMPTY_DATA, noteSections, vaultData } from "./vault-data";

/** 知识库 / Wiki 的真实数据：经宿主转发 `pi-knowledge:read`，cwd 限当前项目，绑定 revision 变了就整页重取。 */

export type VaultStatus =
	| { kind: "loading" }
	| { kind: "unconfigured" }
	| { kind: "ready"; label: string; project: string | null; noteCount: number }
	| { kind: "error"; message: string };

export interface VaultSource {
	status: VaultStatus;
	/** 读一篇笔记并挂到对应资料上（阅读器用）。 */
	readNote: (path: string) => void;
}

const GRAPH_LIMIT = 160;
const RECENT_LIMIT = 40;

const message = (error: unknown) =>
	stripIpcErrorPrefix(error instanceof Error ? error.message : String(error));

function read<T>(cwd: string | null, query: KnowledgeReadRequest["query"], input?: unknown): Promise<T> {
	return getPi().knowledgeRead({
		query,
		...(input === undefined ? {} : { input }),
		...(cwd ? { cwd } : {}),
	}) as Promise<T>;
}

async function loadVault(
	cwd: string | null,
): Promise<{ status: VaultStatus; data: KbData; revision: number | null }> {
	const overview = await read<VaultOverviewView>(cwd, "overview");
	if (!overview.binding) return { status: { kind: "unconfigured" }, data: EMPTY_DATA, revision: null };
	const revision = overview.binding.revision;
	const [graph, recent] = await Promise.all([
		read<VaultGraphView>(cwd, "graph", { revision, limit: GRAPH_LIMIT }),
		read<VaultRecentView>(cwd, "recentByCategory", { revision, limit: RECENT_LIMIT }),
	]);
	const status: VaultStatus = {
		kind: "ready",
		label: overview.binding.label,
		project: overview.project,
		noteCount: overview.index?.noteCount ?? graph.totalNotes,
	};
	return { status, data: vaultData(overview, graph, recent), revision };
}

export function useVaultData(setData: Dispatch<SetStateAction<KbData>>): VaultSource {
	const cwd = useSessionsStore((s) => s.cwd) || null;
	const [status, setStatus] = useState<VaultStatus>({ kind: "loading" });
	const [generation, setGeneration] = useState(0);
	const revision = useRef<number | null>(null);
	useEffect(() => {
		let live = true;
		setStatus({ kind: "loading" });
		void generation;
		loadVault(cwd).then(
			(loaded) => {
				if (!live) return;
				revision.current = loaded.revision;
				setData(loaded.data);
				setStatus(loaded.status);
			},
			(error: unknown) => {
				if (!live) return;
				setData(EMPTY_DATA);
				setStatus({ kind: "error", message: message(error) });
			},
		);
		return () => {
			live = false;
		};
	}, [cwd, generation, setData]);
	const readNote = useCallback(
		(path: string) => {
			const bound = revision.current;
			if (bound === null) return;
			read<VaultNoteReadView>(cwd, "readNote", { path, revision: bound }).then(
				(note) => {
					const sections = noteSections(note);
					setData((data) => ({
						...data,
						docs: data.docs.map((doc) => (doc.id === path ? { ...doc, readerSections: sections } : doc)),
					}));
				},
				(error: unknown) => {
					if (/binding changed/i.test(message(error))) setGeneration((n) => n + 1);
					else setStatus({ kind: "error", message: message(error) });
				},
			);
		},
		[cwd, setData],
	);
	return { status, readNote };
}
