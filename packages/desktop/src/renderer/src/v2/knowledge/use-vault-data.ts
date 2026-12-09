import type {
	KnowledgeReadRequest,
	VaultCategoriesResultView,
	VaultGraphView,
	VaultNoteReadView,
	VaultOverviewView,
	VaultRecentView,
	VaultSearchHitView,
	VaultSearchResultView,
} from "@drone/shared";
import { type Dispatch, type SetStateAction, useCallback, useEffect, useRef, useState } from "react";
import { getPi } from "../../api";
import { stripIpcErrorPrefix } from "../../lib/format";
import { useKnowledgeStore } from "../../stores/knowledge";
import { resolveConfiguredVaultRoot } from "../reader/vault-reader-client";
import type { CognitiveLayer, KbData } from "./types";
import { EMPTY_DATA, extractLinkedPdf, noteSections, vaultData } from "./vault-data";

/** 知识库 / Wiki 的真实数据：经宿主转发 `pi-knowledge:read`，cwd 限当前项目，绑定 revision 变了就整页重取。 */

export type VaultStatus =
	| { kind: "loading" }
	| { kind: "unconfigured" }
	| { kind: "ready"; label: string; project: string | null; noteCount: number; vaultRoot: string | null }
	| { kind: "error"; message: string };

export interface VaultSource {
	status: VaultStatus;
	/** Vault 动态分类注册表与自动发现结果（`pi-knowledge:read` `categories`）。 */
	categoriesState: VaultCategoriesResultView | null;
	/** 当前绑定的 Vault revision（分类写入操作透传校验用）。 */
	bindingRevision: number | null;
	/** 后端 FTS 全文检索命中结果；null 表示未启用搜索或降级到本地筛选。 */
	searchHits: readonly VaultSearchHitView[] | null;
	/** 读一篇笔记并挂到对应资料上（阅读器用）。 */
	readNote: (path: string) => void;
	/** 刷新 Vault 索引与列表（移入回收站或分类变更后调用）。 */
	refresh: () => void;
	/** 懒解析 Vault 根目录（供 PDF 预览与移入回收站使用）。 */
	resolveVaultRoot: () => Promise<string | null>;
}

const GRAPH_LIMIT = 160;
const RECENT_LIMIT = 40;
const SEARCH_LIMIT = 40;
const SEARCH_DEBOUNCE_MS = 200;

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

async function loadVault(cwd: string | null): Promise<{
	status: VaultStatus;
	data: KbData;
	categoriesState: VaultCategoriesResultView | null;
	revision: number | null;
	vaultRoot: string | null;
}> {
	const overview = await read<VaultOverviewView>(cwd, "overview");
	if (!overview.binding)
		return {
			status: { kind: "unconfigured" },
			data: EMPTY_DATA,
			categoriesState: null,
			revision: null,
			vaultRoot: null,
		};
	const revision = overview.binding.revision;
	const vaultRoot =
		extractRootPath(overview.binding) ?? extractRootPath(overview) ?? (await resolveConfiguredVaultRoot());
	const [graph, recent, categoriesState] = await Promise.all([
		read<VaultGraphView>(cwd, "graph", { revision, limit: GRAPH_LIMIT }),
		read<VaultRecentView>(cwd, "recentByCategory", { revision, limit: RECENT_LIMIT }),
		read<VaultCategoriesResultView>(cwd, "categories", { revision }).catch(() => null),
	]);
	const status: VaultStatus = {
		kind: "ready",
		label: overview.binding.label,
		project: overview.project,
		noteCount: overview.index?.noteCount ?? graph.totalNotes,
		vaultRoot,
	};
	return { status, data: vaultData(overview, graph, recent), categoriesState, revision, vaultRoot };
}

function useVaultFtsSearch(
	cwd: string | null,
	searchQuery: string,
	layer: CognitiveLayer,
	ready: boolean,
	revision: Readonly<{ current: number | null }>,
): readonly VaultSearchHitView[] | null {
	const [searchHits, setSearchHits] = useState<readonly VaultSearchHitView[] | null>(null);
	const searchSeq = useRef(0);

	useEffect(() => {
		const trimmed = searchQuery.trim();
		const bound = revision.current;
		if (!trimmed || (layer !== "knowledge" && layer !== "wiki") || !ready || bound === null) {
			searchSeq.current += 1;
			setSearchHits(null);
			return;
		}
		const seq = ++searchSeq.current;
		const timer = setTimeout(() => {
			read<VaultSearchResultView>(cwd, "search", {
				query: trimmed,
				revision: bound,
				limit: SEARCH_LIMIT,
			}).then(
				(res) => {
					if (seq !== searchSeq.current) return;
					setSearchHits(Array.isArray(res?.hits) ? res.hits : []);
				},
				(error: unknown) => {
					if (seq !== searchSeq.current) return;
					console.warn("[knowledge] FTS search failed, falling back to local filter:", message(error));
					setSearchHits(null);
				},
			);
		}, SEARCH_DEBOUNCE_MS);
		return () => {
			clearTimeout(timer);
			searchSeq.current += 1;
		};
	}, [cwd, layer, ready, revision, searchQuery]);

	return searchHits;
}

function useVaultLoader(
	cwd: string | null,
	generation: number,
	setData: Dispatch<SetStateAction<KbData>>,
	revision: { current: number | null },
	rootRef: { current: string | null },
	setStatus: Dispatch<SetStateAction<VaultStatus>>,
) {
	const [categoriesState, setCategoriesState] = useState<VaultCategoriesResultView | null>(null);
	const [bindingRevision, setBindingRevision] = useState<number | null>(null);

	useEffect(() => {
		let live = true;
		setStatus({ kind: "loading" });
		void generation;
		loadVault(cwd).then(
			(loaded) => {
				if (!live) return;
				revision.current = loaded.revision;
				rootRef.current = loaded.vaultRoot;
				setBindingRevision(loaded.revision);
				setCategoriesState(loaded.categoriesState);
				setData(loaded.data);
				setStatus(loaded.status);
			},
			(error: unknown) => {
				if (!live) return;
				revision.current = null;
				rootRef.current = null;
				setBindingRevision(null);
				setCategoriesState(null);
				setData(EMPTY_DATA);
				setStatus({ kind: "error", message: message(error) });
			},
		);
		return () => {
			live = false;
		};
	}, [cwd, generation, revision, rootRef, setData, setStatus]);

	return { categoriesState, bindingRevision };
}

export function useVaultData(
	setData: Dispatch<SetStateAction<KbData>>,
	searchQuery = "",
	layer: CognitiveLayer = "knowledge",
): VaultSource {
	const cwd = useKnowledgeStore((s) => s.targetCwd) || null;
	const [status, setStatus] = useState<VaultStatus>({ kind: "loading" });
	const [generation, setGeneration] = useState(0);
	const revision = useRef<number | null>(null);
	const rootRef = useRef<string | null>(null);
	const { categoriesState, bindingRevision } = useVaultLoader(
		cwd,
		generation,
		setData,
		revision,
		rootRef,
		setStatus,
	);
	const searchHits = useVaultFtsSearch(cwd, searchQuery, layer, status.kind === "ready", revision);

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

	return { status, categoriesState, bindingRevision, searchHits, readNote, refresh, resolveVaultRoot };
}
