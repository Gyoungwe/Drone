import type { MemoryCreateInput } from "@drone/shared";
import type { Dispatch, SetStateAction } from "react";
import { getPi } from "../../api";
import type { useT } from "../../i18n";
import type { zhKnowledgeV2 } from "../../i18n/sections/knowledge-v2.zh";
import { stripIpcErrorPrefix } from "../../lib/format";
import { pushToast } from "../../stores/toasts";
import { askConfirm } from "../confirm-store";
import { stripWikiMarks, withMemory, withoutPath } from "./kn-mutations";
import type { CognitiveLayer, KbData, KbDocument, LinkedMemory, WikiNode } from "./types";
import type { GraphPhysics } from "./use-graph-physics";
import type { NavPatch, NavState } from "./use-kn-state";
import type { VaultSource } from "./use-vault-data";

/** 页面动作（导航、阅读器、真实记忆写入与移入回收站）。彻底移除静态假数据，直连宿主记忆与文件 API。 */

export interface KnCtx {
	data: KbData;
	setData: Dispatch<SetStateAction<KbData>>;
	nav: NavState;
	patch: (p: NavPatch) => void;
	physics: GraphPhysics;
	t: ReturnType<typeof useT>;
	cwd: string | null;
	projectMemoryAvailable: boolean;
	reloadMemory: () => Promise<void>;
	vaultSource: VaultSource;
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

function toTitle(raw: string, fallback: string): string {
	const single = raw.replaceAll(/\s+/g, " ").trim();
	const chosen = single || fallback;
	return chosen.length > 120 ? `${chosen.slice(0, 117)}…` : chosen;
}

async function persistMemory(
	ctx: KnCtx,
	input: Omit<MemoryCreateInput, "layer" | "kind">,
	localMem: Omit<LinkedMemory, "id">,
	solidify: boolean,
	toastKey: KnToastKey,
	toastDetail?: string,
): Promise<void> {
	const layer: MemoryCreateInput["layer"] = ctx.cwd && ctx.projectMemoryAvailable ? "project" : "global";
	try {
		const res = await getPi().memoryCreate(ctx.cwd, { layer, kind: "file", ...input });
		const id = res.ref.kind === "file" ? res.ref.file : String(res.ref.id);
		ctx.setData((data) => withMemory(data, { id, ...localMem }, solidify));
		await ctx.reloadMemory();
		knToast(toastKey, toastDetail);
	} catch (error: unknown) {
		const msg = stripIpcErrorPrefix(error instanceof Error ? error.message : String(error));
		pushToast("error", "memoryPage.v2.toast.memorySaveFailed", msg);
	}
}

/** 划词 / 选区真实存为记忆（带文档路径与页码/行号溯源）。 */
export async function saveSelectionMemory(
	ctx: KnCtx,
	doc: KbDocument,
	selectedText: string,
	pageOrRange: string,
): Promise<void> {
	const clean = stripWikiMarks(selectedText).trim();
	if (!clean) return;
	const loc = pageOrRange.trim() || doc.ext;
	const provenance = ctx.t("memoryPage.v2.reader.provenanceLine", { path: doc.id, loc });
	await persistMemory(
		ctx,
		{
			title: toTitle(clean, doc.title),
			description: `${doc.title} (${loc})`.slice(0, 200),
			body: `${clean}\n\n${provenance}`,
			claim: "fact",
			type: "reference",
			sources: [{ kind: "note", ref: doc.id, label: `${doc.title} (${loc})`.slice(0, 200) }],
		},
		{
			category: doc.ext,
			content: `${clean} — ${provenance}`,
			wikiId: doc.wikiIds[0] ?? "",
			docId: doc.id,
			recalled: 1,
		},
		false,
		"cited",
		`${doc.title} (${loc})`,
	);
}

/** 段落摘录为真实记忆。 */
export async function citePassage(
	ctx: KnCtx,
	doc: KbDocument,
	passage: string,
	pageOrRange?: string,
): Promise<void> {
	await saveSelectionMemory(ctx, doc, passage, pageOrRange ?? doc.ext);
}

/** 从文档正文 / 摘要提炼为真实记忆。 */
export async function antExtract(ctx: KnCtx, doc: KbDocument | undefined): Promise<void> {
	if (!doc) return;
	ctx.patch({ streaming: true });
	const rawText = doc.readerSections?.[0]?.text || doc.excerpt || doc.title;
	const loc = doc.readerSections?.[0]?.page || doc.ext;
	try {
		await saveSelectionMemory(ctx, doc, rawText.slice(0, 800), loc);
	} finally {
		ctx.patch({ streaming: false });
	}
}

/** 将 Wiki 词条固化为真实记忆。 */
export async function solidifyNode(ctx: KnCtx, node: WikiNode): Promise<void> {
	const provenance = ctx.t("memoryPage.v2.reader.provenanceLine", { path: node.id, loc: "Wiki" });
	await persistMemory(
		ctx,
		{
			title: toTitle(node.slug, node.id),
			description: `${node.kind} · ${node.id}`.slice(0, 200),
			body: `${node.summary}\n\n${provenance}`,
			claim: "judgment",
			type: "project",
			sources: [{ kind: "wiki", ref: node.id, label: node.slug.slice(0, 200) }],
		},
		{
			category: node.kind,
			content: `${node.slug}: ${node.summary}`,
			wikiId: node.id,
			docId: node.docIds[0] ?? "",
			recalled: 1,
		},
		true,
		"solidified",
		`[[${node.slug}]]`,
	);
}

function isSafeVaultTarget(targetPath: string, vaultRoot: string): boolean {
	const target = targetPath.trim();
	const root = vaultRoot.trim();
	if (!target || !root || target.includes("\0") || root.includes("\0")) return false;
	const normTarget = target.replaceAll("\\", "/");
	const normRoot = root.replaceAll("\\", "/").replace(/\/+$/, "");
	const segments = normTarget.split("/");
	if (segments.includes("..")) return false;
	const isAbs = normTarget.startsWith("/") || /^[a-zA-Z]:\//.test(normTarget);
	if (isAbs) {
		return normTarget.startsWith(`${normRoot}/`);
	}
	return true;
}

/** 在外部编辑器（.md / 文本）或系统默认应用（.pdf）中打开知识库文件。 */
export async function openInExternalEditor(
	ctx: KnCtx,
	targetPath: string,
	opts?: { openDefault?: boolean },
): Promise<void> {
	if (ctx.vaultSource.status.kind !== "ready") return;
	try {
		const vaultRoot = await ctx.vaultSource.resolveVaultRoot();
		if (!vaultRoot || !isSafeVaultTarget(targetPath, vaultRoot)) {
			throw new Error(ctx.t("memoryPage.v2.reader.openExternalUnbound"));
		}
		const isPdf = opts?.openDefault || targetPath.trim().toLowerCase().endsWith(".pdf");
		await getPi().fileAction(isPdf ? "openDefault" : "openInEditor", targetPath, vaultRoot, null);
	} catch (error: unknown) {
		const msg = stripIpcErrorPrefix(error instanceof Error ? error.message : String(error));
		pushToast("error", "memoryPage.v2.toast.openExternalFailed", msg);
	}
}

/** 将知识库文档或 Wiki 词条移入系统回收站（二次确认 + 同步状态与 Vault 刷新）。 */
export async function deleteVaultFile(ctx: KnCtx, targetPath: string, title: string): Promise<void> {
	if (ctx.vaultSource.status.kind !== "ready") return;
	const ok = await askConfirm({
		title: ctx.t("memoryPage.v2.delete.confirmTitle", { title }),
		body: ctx.t("memoryPage.v2.delete.confirmBody"),
		confirmLabel: ctx.t("memoryPage.v2.delete.confirmLabel"),
		danger: true,
	});
	if (!ok) return;
	try {
		const vaultRoot = await ctx.vaultSource.resolveVaultRoot();
		if (!vaultRoot || !isSafeVaultTarget(targetPath, vaultRoot)) {
			throw new Error(ctx.t("memoryPage.v2.delete.unboundReason"));
		}
		await getPi().fileAction("trash", targetPath, vaultRoot, null);
		ctx.setData((data) => withoutPath(data, targetPath));
		ctx.patch((nav) => ({
			readingDocId: nav.readingDocId === targetPath ? null : nav.readingDocId,
			selectedDocId: nav.selectedDocId === targetPath ? null : nav.selectedDocId,
			selectedWikiId: nav.selectedWikiId === targetPath ? "" : nav.selectedWikiId,
		}));
		ctx.vaultSource.refresh();
		knToast("trashed", title);
	} catch (error: unknown) {
		const msg = stripIpcErrorPrefix(error instanceof Error ? error.message : String(error));
		pushToast("error", "memoryPage.v2.toast.trashFailed", msg);
	}
}
