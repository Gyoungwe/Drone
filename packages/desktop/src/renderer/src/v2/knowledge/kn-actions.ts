import type { Dispatch, SetStateAction } from "react";
import type { useT } from "../../i18n";
import type { zhKnowledgeV2 } from "../../i18n/sections/knowledge-v2.zh";
import { pushToast } from "../../stores/toasts";
import { stripWikiMarks, withDoc, withMemory } from "./kn-mutations";
import { sampleImportedDoc } from "./sample-docs";
import { SAMPLE_COPY } from "./sample-graph";
import type { CognitiveLayer, KbData, KbDocument, LinkedMemory, WikiNode } from "./types";
import type { GraphPhysics } from "./use-graph-physics";
import type { NavPatch, NavState } from "./use-kn-state";

/** 页面动作（导航、阅读器、记忆提炼与导入）。静态原型：只改本地示例数据，提示走共用提示条。 */

export interface KnCtx {
	data: KbData;
	setData: Dispatch<SetStateAction<KbData>>;
	nav: NavState;
	patch: (p: NavPatch) => void;
	physics: GraphPhysics;
	t: ReturnType<typeof useT>;
}

export type KnToastKey = keyof typeof zhKnowledgeV2.toast;

export function knToast(key: KnToastKey, detail?: string): void {
	pushToast("info", `memoryPage.v2.toast.${key}`, detail);
}

export function uid(prefix: string): string {
	return `${prefix}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

export function switchLayer(ctx: KnCtx, layer: CognitiveLayer): void {
	ctx.patch((nav) => ({
		layer,
		linkMode: false,
		readingDocId: layer === "knowledge" ? nav.readingDocId : null,
	}));
}

export function openReader(ctx: KnCtx, docId: string): void {
	ctx.patch({ selectedDocId: docId, readingDocId: docId, layer: "knowledge", linkMode: false });
}

/** 选中词条（右栏改看词条）；`toWiki` 时同时切到 Wiki 层。 */
export function focusWiki(ctx: KnCtx, wikiId: string, toWiki: boolean): void {
	ctx.patch({
		selectedDocId: null,
		selectedWikiId: wikiId,
		...(toWiki ? { layer: "wiki" as const, linkMode: false, readingDocId: null } : {}),
	});
}

function memoryFrom(doc: KbDocument, copy: { category: string; content: string }): LinkedMemory {
	return { id: uid("m"), ...copy, wikiId: doc.wikiIds[0] ?? "w_tox", docId: doc.id, recalled: 1 };
}

/** 蚂蚁从资料抽取：先亮流光，片刻后把摘录写成一条记忆并挂回资料。 */
export function antExtract(ctx: KnCtx, doc: KbDocument | undefined): void {
	if (!doc) return;
	ctx.patch({ streaming: true });
	knToast("extracting", `「${doc.title.slice(0, 22)}…」`);
	setTimeout(() => {
		ctx.patch({ streaming: false });
		ctx.setData((data) => withMemory(data, memoryFrom(doc, SAMPLE_COPY.docMemory(doc.ext, doc.excerpt))));
		knToast("extracted");
	}, 750);
}

export function citePassage(ctx: KnCtx, doc: KbDocument, passage: string): void {
	const mem = memoryFrom(doc, SAMPLE_COPY.citeMemory(doc.ext, stripWikiMarks(passage)));
	ctx.setData((data) => withMemory(data, mem));
	knToast("cited");
}

export function solidifyNode(ctx: KnCtx, node: WikiNode): void {
	const mem: LinkedMemory = {
		id: uid("m"),
		...SAMPLE_COPY.nodeMemory(node.slug, node.summary),
		wikiId: node.id,
		docId: node.docIds[0] ?? ctx.data.docs[0]?.id ?? "doc_natmed",
		recalled: 1,
	};
	ctx.setData((data) => withMemory(data, mem, true));
	knToast("solidified", `[[${node.slug}]] → ${ctx.nav.project}`);
}

/** 导入资料（静态原型：片刻后放入一篇示例文献并在阅读器中打开）。 */
export function importDoc(ctx: KnCtx): void {
	ctx.patch({ streaming: true });
	setTimeout(() => {
		const doc = sampleImportedDoc(uid("doc"));
		ctx.setData((data) => withDoc(data, doc));
		ctx.patch({ streaming: false });
		openReader(ctx, doc.id);
		knToast("imported", "[[TOX]]、[[PDCD1 / LAG3]]");
	}, 650);
}
