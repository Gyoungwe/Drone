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
import { EMPTY_DATA, extractLinkedPdf, noteSections, vaultData } from "./vault-data";

/** 知识库 / Wiki 的真实数据：经宿主转发 `pi-knowledge:read`，cwd 限当前项目，绑定 revision 变了就整页重取。 */

export type VaultStatus =
	| { kind: "loading" }
	| { kind: "unconfigured" }
	| { kind: "ready"; label: string; project: string | null; noteCount: number; vaultRoot: string | null }
	| { kind: "error"; message: string };

export interface VaultSource {
	status: VaultStatus;
	/** 读一篇笔记并挂到对应资料上（阅读器用）。 */
	readNote: (path: string) => void;
	/** 刷新 Vault 索引与列表（移入回收站后调用）。 */
	refresh: () => void;
	/** 懒解析 Vault 根目录（供 PDF 预览与移入回收站使用）。 */
	resolveVaultRoot: () => Promise<string | null>;
}

const GRAPH_LIMIT = 160;
const RECENT_LIMIT = 40;

const message = (error: unknown) =>
	stripIpcErrorPrefix(error instanceof Error ? error.message : String(error));

function extractRootPath(obj: unknown): string | null {
	if (!obj || typeof obj !== "object") return null;
	const rec = obj as Record<string, unknown>;
	for (const key of ["vaultRoot", "root", "vaultPath", "rootPath", "path", "dir", "vault"]) {
		const val = rec[key];
		if (typeof val === "string" && val.trim()) return val.trim();
	}
	return null;
}

function read<T>(cwd: string | null, query: KnowledgeReadRequest["query"], input?: unknown): Promise<T> {
	return getPi().knowledgeRead({
		query,
		...(input === undefined ? {} : { input }),
		...(cwd ? { cwd } : {}),
	}) as Promise<T>;
}

async function resolveConfiguredVaultRoot(): Promise<string | null> {
	const pi = getPi();
	if (typeof pi.getKnowledgeVaultConfig === "function") {
		try {
			const cfg = await pi.getKnowledgeVaultConfig();
			if (cfg?.enabled && typeof cfg.vault === "string" && cfg.vault.trim()) {
				return cfg.vault.trim();
			}
		} catch {
			// ignore when mocked or unavailable
		}
	}
	if (typeof pi.formalKnowledgeVault === "function") {
		try {
			const formal = await pi.formalKnowledgeVault();
			if (typeof formal === "string" && formal.trim()) return formal.trim();
		} catch {
			// ignore when mocked or unavailable
		}
	}
	return null;
}

async function loadVault(
	cwd: string | null,
): Promise<{ status: VaultStatus; data: KbData; revision: number | null; vaultRoot: string | null }> {
	const overview = await read<VaultOverviewView>(cwd, "overview");
	if (!overview.binding)
		return { status: { kind: "unconfigured" }, data: EMPTY_DATA, revision: null, vaultRoot: null };
	const revision = overview.binding.revision;
	const vaultRoot =
		extractRootPath(overview.binding) ?? extractRootPath(overview) ?? (await resolveConfiguredVaultRoot());
	const [graph, recent] = await Promise.all([
		read<VaultGraphView>(cwd, "graph", { revision, limit: GRAPH_LIMIT }),
		read<VaultRecentView>(cwd, "recentByCategory", { revision, limit: RECENT_LIMIT }),
	]);
	const status: VaultStatus = {
		kind: "ready",
		label: overview.binding.label,
		project: overview.project,
		noteCount: overview.index?.noteCount ?? graph.totalNotes,
		vaultRoot,
	};
	return { status, data: vaultData(overview, graph, recent), revision, vaultRoot };
}

export function useVaultData(setData: Dispatch<SetStateAction<KbData>>): VaultSource {
	const cwd = useSessionsStore((s) => s.cwd) || null;
	const [status, setStatus] = useState<VaultStatus>({ kind: "loading" });
	const [generation, setGeneration] = useState(0);
	const revision = useRef<number | null>(null);
	const rootRef = useRef<string | null>(null);

	useEffect(() => {
		let live = true;
		setStatus({ kind: "loading" });
		void generation;
		loadVault(cwd).then(
			(loaded) => {
				if (!live) return;
				revision.current = loaded.revision;
				rootRef.current = loaded.vaultRoot;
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

	const refresh = useCallback(() => setGeneration((n) => n + 1), []);

	const resolveVaultRoot = useCallback(async (): Promise<string | null> => {
		if (rootRef.current) return rootRef.current;
		try {
			const binding = await read<unknown>(cwd, "binding");
			const found = extractRootPath(binding);
			if (found) {
				rootRef.current = found;
				return found;
			}
		} catch {
			// binding query may not be mocked in unit tests
		}
		const configured = await resolveConfiguredVaultRoot();
		if (configured) {
			rootRef.current = configured;
			return configured;
		}
		return null;
	}, [cwd]);

	const readNote = useCallback(
		(path: string) => {
			const bound = revision.current;
			if (bound === null || path.toLowerCase().endsWith(".pdf")) return;
			read<VaultNoteReadView>(cwd, "readNote", { path, revision: bound }).then(
				(note) => {
					const sections = noteSections(note);
					const linkedPdf = note.missing ? undefined : extractLinkedPdf(note.text, path);
					setData((data) => ({
						...data,
						docs: data.docs.map((doc) =>
							doc.id === path
								? { ...doc, readerSections: sections, ...(linkedPdf ? { pdfPath: linkedPdf } : {}) }
								: doc,
						),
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

	return { status, readNote, refresh, resolveVaultRoot };
}
