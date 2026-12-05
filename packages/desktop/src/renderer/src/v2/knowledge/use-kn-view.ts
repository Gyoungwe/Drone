import { useEffect } from "react";
import { useT } from "../../i18n";
import { useKnowledgeStore } from "../../stores/knowledge";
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
import type { CognitiveLayer, GraphCamera, KbData, KbDocument, WikiNode } from "./types";
import { type GraphPhysics, useGraphPhysics } from "./use-graph-physics";
import { type KnDerived, type NavPatch, type NavState, useKnDerived, useKnState } from "./use-kn-state";
import { type MemoryLayerData, useMemoryLayer } from "./use-memory-layer";
import { useVaultData, type VaultStatus } from "./use-vault-data";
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
	/** 知识库 / Wiki 的数据来源状态（pi-knowledge 读话题） */
	vault: VaultStatus;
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

export function useKnView(initialLayer: CognitiveLayer): KnView {
	const t = useT();
	const { data, setData, nav, patch } = useKnState(initialLayer);
	const derived = useKnDerived(data, nav);
	const { physics, cam, panning } = useGraphPhysics({
		nodes: data.nodes,
		edges: data.edges,
		selectedId: nav.selectedWikiId,
		physicsOn: nav.physicsOn,
		onNodeTap: (id) => patch({ selectedDocId: null, selectedWikiId: id }),
	});
	const source = useVaultData(setData);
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
			bound.openReader(docId);
			if (!data.docs.find((doc) => doc.id === docId)?.readerSections) source.readNote(docId);
		},
	};
	const pending = useKnowledgeStore((s) => s.note);
	const ready = source.status.kind === "ready";
	const { readNote } = source;
	// 对话里点的 knowledge:// 链接：Vault 读好后在阅读器里打开那篇笔记
	useEffect(() => {
		if (!ready || !pending) return;
		const note = useKnowledgeStore.getState().takeNote();
		if (!note) return;
		const stub = docFromNote({ path: note, title: note, kind: "note" }, false);
		setData((d) => (d.docs.some((doc) => doc.id === note) ? d : { ...d, docs: [stub, ...d.docs] }));
		patch({ selectedDocId: note, readingDocId: note, layer: "knowledge", linkMode: false });
		readNote(note);
	}, [ready, pending, setData, patch, readNote]);
	return { data, nav, patch, derived, physics, cam, panning, actions, memory, vault: source.status };
}
