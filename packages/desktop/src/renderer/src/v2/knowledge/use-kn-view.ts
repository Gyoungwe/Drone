import type { MemoryEntryView, MemorySource, VaultCategoriesResultView } from "@drone/shared";
import { type Dispatch, type SetStateAction, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { getPi } from "../../api";
import { useT } from "../../i18n";
import { useKnowledgeStore } from "../../stores/knowledge";
import { SHELL_COMPACT_BREAKPOINT } from "../shell/WorkbenchShell";
import {
	antExtract,
	citePassage,
	deleteVaultFile,
	focusWiki,
	type KnCtx,
	openInExternalEditor,
	openReader,
	saveSelectionMemory,
	solidifyNode,
	switchLayer,
} from "./kn-actions";
import { addNode, createLink, radialFocus, toggleLinkMode, togglePhysics, zoomBy } from "./kn-graph-actions";
import { BUILTIN_WIKI_CATEGORY_SET, classifyWikiNode } from "./knowledge-categories";
import type { CognitiveLayer, GraphCamera, KbData, KbDocument, WikiNode } from "./types";
import { type GraphPhysics, useGraphPhysics } from "./use-graph-physics";
import { type KnDerived, type NavPatch, type NavState, useKnDerived, useKnState } from "./use-kn-state";
import { entryKey, type MemoryLayerData, matchesQuery, useMemoryLayer } from "./use-memory-layer";
import { useVaultData, type VaultStatus } from "./use-vault-data";
import type { TidyTab } from "./VaultTidyReviewModal";
import { docFromNote } from "./vault-data";

/** 页面组合根：数据 + 导航 + 推导 + 图谱物理 + 动作，整体交给各层组件。 */

export interface KnActions {
	switchLayer: (layer: CognitiveLayer) => void;
	openReader: (docId: string) => void;
	focusWiki: (wikiId: string, toWiki: boolean) => void;
	antExtract: (doc: KbDocument | undefined) => Promise<void>;
	citePassage: (doc: KbDocument, passage: string, pageOrRange?: string) => Promise<void>;
	saveSelectionMemory: (doc: KbDocument, selectedText: string, pageOrRange: string) => Promise<void>;
	solidifyNode: (node: WikiNode) => Promise<void>;
	openInExternalEditor: (targetPath: string, opts?: { openDefault?: boolean }) => Promise<void>;
	deleteVaultFile: (targetPath: string, title: string) => Promise<void>;
	resolveVaultRoot: () => Promise<string | null>;
	createLink: (sourceId: string, targetId: string) => void;
	radialFocus: (centerId: string) => void;
	addNode: () => void;
	toggleLinkMode: () => void;
	togglePhysics: () => void;
	zoomBy: (factor: number) => void;
}

export type VaultModalKind = "bind" | "tidy" | "post-bind" | "deep-tidy" | "categories" | null;

export interface KnView {
	data: KbData;
	nav: NavState;
	patch: (p: NavPatch) => void;
	derived: KnDerived;
	physics: GraphPhysics;
	cam: GraphCamera;
	panning: boolean;
	actions: KnActions;
	/** 记忆层的真实数据（宿主记忆接口） */
	memory: MemoryLayerData;
	/** 当前在记忆层右栏检视的条目 */
	inspectedMemory: MemoryEntryView | null;
	/** 选中一条记忆并自动展开右侧栏 */
	selectMemory: (entry: MemoryEntryView) => void;
	/** 右侧栏受控展开状态 */
	sideOpen: boolean;
	setSideOpen: (open: boolean) => void;
	/** 展开右侧栏（如点击资料卡片时） */
	openSide: () => void;
	/** 右栏点击来源芯片后通知左栏执行来源反查 */
	pendingSourcePick: MemorySource | null;
	pickMemorySource: (source: MemorySource) => void;
	clearPendingSourcePick: () => void;
	/** 知识库 / Wiki 的数据来源状态（pi-knowledge 读话题） */
	vault: VaultStatus;
	/** Vault 动态分类注册表与自动发现状态 */
	categoriesState?: VaultCategoriesResultView | null;
	/** 当前绑定的 Vault revision */
	bindingRevision?: number | null;
	/** 绑定/整理弹窗状态 */
	vaultModal: VaultModalKind;
	setVaultModal: (modal: VaultModalKind) => void;
	/** 刚完成绑定的知识库目录（供绑定后体检与整理向导弹窗使用） */
	postBindVaultPath: string;
	/** 打开整理弹窗时是否自动触发一次健康体检与 tidyPlan 扫描 */
	tidyAutoScan: boolean;
	/** 打开整理弹窗时的初始页签 */
	tidyInitialTab: TidyTab;
	/** 模式 B 向导的默认只读源库路径 */
	modeBSourceVault: string;
	openPostBind: (vaultPath: string) => void;
	openTidy: (opts?: { autoScan?: boolean; initialTab?: TidyTab; sourceVault?: string }) => void;
	/** 待审核 Wiki 候选 + 待应用整理方案数量徽标 */
	pendingBadgeCount: number;
	/** 主动刷新 Vault 索引与列表 */
	refreshVault: () => void;
}

function bindActions(ctx: KnCtx): KnActions {
	return {
		switchLayer: (layer) => switchLayer(ctx, layer),
		openReader: (docId) => openReader(ctx, docId),
		focusWiki: (wikiId, toWiki) => focusWiki(ctx, wikiId, toWiki),
		antExtract: (doc) => antExtract(ctx, doc),
		citePassage: (doc, passage, pageOrRange) => citePassage(ctx, doc, passage, pageOrRange),
		saveSelectionMemory: (doc, text, loc) => saveSelectionMemory(ctx, doc, text, loc),
		solidifyNode: (node) => solidifyNode(ctx, node),
		openInExternalEditor: (targetPath, opts) => openInExternalEditor(ctx, targetPath, opts),
		deleteVaultFile: (targetPath, title) => deleteVaultFile(ctx, targetPath, title),
		resolveVaultRoot: () => ctx.vaultSource.resolveVaultRoot(),
		createLink: (sourceId, targetId) => createLink(ctx, sourceId, targetId),
		radialFocus: (centerId) => radialFocus(ctx, centerId),
		addNode: () => addNode(ctx),
		toggleLinkMode: () => toggleLinkMode(ctx),
		togglePhysics: () => togglePhysics(ctx),
		zoomBy: (factor) => zoomBy(ctx, factor),
	};
}

function usePendingBadgeCount(ready: boolean, cwd: string | null, paused: boolean): number {
	const [count, setCount] = useState(0);
	useEffect(() => {
		if (!ready) {
			setCount(0);
			return;
		}
		if (paused) return;
		let live = true;
		const scope = cwd ? { cwd } : {};
		void getPi()
			.knowledgeRead({ query: "overview", ...scope })
			.then(async (res) => {
				const rev = (res as { binding?: { revision?: number } | null })?.binding?.revision;
				if (!live || typeof rev !== "number") return;
				const [reviews, plans] = await Promise.allSettled([
					getPi().knowledgeRead({ query: "reviews", input: { revision: rev, limit: 20 }, ...scope }),
					getPi().knowledgeRead({ query: "tidyPlans", input: { revision: rev }, ...scope }),
				]);
				if (!live) return;
				const rCount =
					reviews.status === "fulfilled" && Array.isArray((reviews.value as { items?: unknown[] })?.items)
						? (reviews.value as { items: unknown[] }).items.length
						: 0;
				const pCount = plans.status === "fulfilled" && Array.isArray(plans.value) ? plans.value.length : 0;
				setCount(rCount + pCount);
			})
			.catch(() => undefined);
		return () => {
			live = false;
		};
	}, [ready, cwd, paused]);
	return count;
}

function useVaultModalControls() {
	const [vaultModal, setVaultModalRaw] = useState<VaultModalKind>(null);
	const [postBindVaultPath, setPostBindVaultPath] = useState("");
	const [tidyAutoScan, setTidyAutoScan] = useState(false);
	const [tidyInitialTab, setTidyInitialTab] = useState<TidyTab>("tidy");
	const [modeBSourceVault, setModeBSourceVault] = useState("");
	const setVaultModal = (modal: VaultModalKind) => {
		if (modal !== "tidy") {
			setTidyAutoScan(false);
			setTidyInitialTab("tidy");
		}
		setVaultModalRaw(modal);
	};
	const openPostBind = (vaultPath: string) => {
		setPostBindVaultPath(vaultPath);
		setTidyAutoScan(false);
		setVaultModalRaw("post-bind");
	};
	const openTidy = (opts?: { autoScan?: boolean; initialTab?: TidyTab; sourceVault?: string }) => {
		setTidyAutoScan(Boolean(opts?.autoScan));
		setTidyInitialTab(opts?.initialTab ?? "tidy");
		if (opts?.sourceVault !== undefined) setModeBSourceVault(opts.sourceVault);
		setVaultModalRaw("tidy");
	};
	return {
		vaultModal,
		setVaultModal,
		postBindVaultPath,
		tidyAutoScan,
		tidyInitialTab,
		modeBSourceVault,
		openPostBind,
		openTidy,
	};
}

function useMemoryInspection(nav: NavState, patch: (p: NavPatch) => void, memory: MemoryLayerData) {
	const [sideOpen, setSideOpen] = useState(
		() => typeof window === "undefined" || window.innerWidth >= SHELL_COMPACT_BREAKPOINT,
	);
	const [pendingSourcePick, setPendingSourcePick] = useState<MemorySource | null>(null);
	const openSide = useCallback(() => setSideOpen(true), []);
	const allMemories = useMemo(
		() => [...(memory.project ?? []), ...memory.global],
		[memory.project, memory.global],
	);
	const visibleMemories = useMemo(
		() => (nav.query.trim() ? allMemories.filter((entry) => matchesQuery(entry, nav.query)) : allMemories),
		[allMemories, nav.query],
	);
	const prevCwdRef = useRef(memory.cwd);
	useEffect(() => {
		if (prevCwdRef.current === memory.cwd) return;
		prevCwdRef.current = memory.cwd;
		patch({ selectedMemoryKey: null });
	}, [memory.cwd, patch]);
	const inspectedMemory = useMemo(() => {
		if (nav.layer !== "memory") return null;
		if (nav.selectedMemoryKey) {
			const hit = visibleMemories.find((entry) => entryKey(entry) === nav.selectedMemoryKey);
			if (hit) return hit;
		}
		return visibleMemories[0] ?? null;
	}, [nav.layer, nav.selectedMemoryKey, visibleMemories]);
	const selectMemory = useCallback(
		(entry: MemoryEntryView) => {
			patch((prev) => ({
				selectedMemoryKey: entryKey(entry),
				...(prev.query.trim() && !matchesQuery(entry, prev.query) ? { query: "" } : {}),
			}));
			setSideOpen(true);
		},
		[patch],
	);
	const pickMemorySource = useCallback((source: MemorySource) => setPendingSourcePick(source), []);
	const clearPendingSourcePick = useCallback(() => setPendingSourcePick(null), []);
	return {
		inspectedMemory,
		selectMemory,
		sideOpen,
		setSideOpen,
		openSide,
		pendingSourcePick,
		pickMemorySource,
		clearPendingSourcePick,
	};
}

function useValidWikiCatGuard(
	ready: boolean,
	wikiCat: string,
	nodes: readonly WikiNode[],
	categoriesState: VaultCategoriesResultView | null,
	patch: (p: NavPatch) => void,
) {
	useEffect(() => {
		if (!ready || wikiCat === "all" || wikiCat === "other" || BUILTIN_WIKI_CATEGORY_SET.has(wikiCat)) return;
		const inRegistry =
			(categoriesState?.categories ?? []).some((c) => c.id === wikiCat) ||
			(categoriesState?.discovered ?? []).some((c) => c.id === wikiCat);
		const inNodes = nodes.some((n) => (n.category ?? classifyWikiNode(n)) === wikiCat);
		if (!inRegistry && !inNodes) patch({ wikiCat: "all", wikiExpandAll: false });
	}, [ready, wikiCat, nodes, categoriesState, patch]);
}

function usePendingKnowledgeNote(
	ready: boolean,
	setData: Dispatch<SetStateAction<KbData>>,
	patch: (p: NavPatch) => void,
	readNote: (path: string) => void,
) {
	const pending = useKnowledgeStore((s) => s.note);
	useEffect(() => {
		if (!ready || !pending) return;
		const note = useKnowledgeStore.getState().takeNote();
		if (!note) return;
		const stub = docFromNote({ path: note, title: note, kind: "note" }, false);
		setData((d) => (d.docs.some((doc) => doc.id === note) ? d : { ...d, docs: [stub, ...d.docs] }));
		patch({ selectedDocId: note, readingDocId: note, layer: "knowledge", linkMode: false });
		readNote(note);
	}, [ready, pending, setData, patch, readNote]);
}

export function useKnView(initialLayer: CognitiveLayer): KnView {
	const t = useT();
	const { data, setData, nav, patch } = useKnState(initialLayer);
	const source = useVaultData(setData, nav.query, nav.layer);
	const derived = useKnDerived(data, nav, source.searchHits);
	const { physics, cam, panning } = useGraphPhysics({
		nodes: data.nodes,
		edges: data.edges,
		selectedId: nav.selectedWikiId,
		physicsOn: nav.physicsOn,
		onNodeTap: (id) => patch({ selectedDocId: null, selectedWikiId: id }),
	});
	const memory = useMemoryLayer();
	const bound = bindActions({
		data,
		setData,
		nav,
		patch,
		physics,
		t,
		cwd: memory.cwd,
		projectMemoryAvailable: memory.project !== null,
		reloadMemory: memory.page.reload,
		vaultSource: source,
	});
	const actions: KnActions = {
		...bound,
		openReader: (docId) => {
			if (!data.docs.some((doc) => doc.id === docId)) {
				const hit = derived.docs.find((doc) => doc.id === docId);
				if (hit)
					setData((d) => (d.docs.some((doc) => doc.id === docId) ? d : { ...d, docs: [hit, ...d.docs] }));
			}
			bound.openReader(docId);
			if (!data.docs.find((doc) => doc.id === docId)?.readerSections) source.readNote(docId);
		},
	};
	const modals = useVaultModalControls();
	const memInspect = useMemoryInspection(nav, patch, memory);
	const ready = source.status.kind === "ready";
	const pendingBadgeCount = usePendingBadgeCount(ready, memory.cwd, modals.vaultModal !== null);
	useValidWikiCatGuard(ready, nav.wikiCat, data.nodes, source.categoriesState, patch);
	usePendingKnowledgeNote(ready, setData, patch, source.readNote);
	return {
		data,
		nav,
		patch,
		derived,
		physics,
		cam,
		panning,
		actions,
		memory,
		...memInspect,
		vault: source.status,
		categoriesState: source.categoriesState,
		bindingRevision: source.bindingRevision,
		...modals,
		pendingBadgeCount,
		refreshVault: source.refresh,
	};
}
