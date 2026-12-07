import { useT } from "../../i18n";
import { StatusChip, UnderlineTabs, V2Button } from "../primitives";
import { FileBadge, ListHint, pickAll, TrashButton, WikiChip } from "./KnParts";
import type { KbCategory, KbDocument } from "./types";
import type { KnView } from "./use-kn-view";
import { VaultOnboardingCard } from "./VaultOnboardingCard";

/** 知识库层：细线下划线的资料类型筛选 + 只读原料仓列表（单击看右栏，双击或「阅读原文」进阅读器）。 */

const CATEGORIES: readonly KbCategory[] = ["all", "PDF", "H5AD", "CSV", "MD"];

function CategoryBar({ view }: { view: KnView }) {
	const t = useT();
	const count = (cat: KbCategory) =>
		cat === "all" ? view.data.docs.length : view.data.docs.filter((d) => d.ext === cat).length;
	return (
		<UnderlineTabs
			className="v2-kn-cats"
			ariaLabel={t("memoryPage.v2.kb.filterLabel")}
			value={view.nav.kbCat}
			tabs={CATEGORIES.map((cat) => ({
				id: cat,
				label: t(`memoryPage.v2.kb.cat.${cat}`),
				count: count(cat),
			}))}
			onChange={(kbCat) => view.patch({ kbCat })}
		/>
	);
}

function DocRow({ view, doc }: { view: KnView; doc: KbDocument }) {
	const t = useT();
	const { actions } = view;
	const selected = view.nav.selectedDocId === doc.id;
	const canDelete = view.vault.kind === "ready";
	return (
		<div className="v2-kn-doc" data-selected={selected || undefined}>
			<button
				type="button"
				className="v2-kn-doc-hit"
				aria-label={doc.title}
				aria-pressed={selected}
				onClick={() => {
					view.patch({ selectedDocId: doc.id });
					view.openSide();
				}}
				onDoubleClick={() => actions.openReader(doc.id)}
			/>
			<div className="v2-kn-doc-main">
				<FileBadge ext={doc.ext} large />
				<div className="v2-kn-doc-text">
					<div className="v2-kn-doc-title">{doc.title}</div>
					<div className="v2-kn-doc-meta">{doc.meta}</div>
					{doc.excerpt && <p className="v2-kn-excerpt">{doc.excerpt}</p>}
					<div className="v2-kn-chips">
						{pickAll(view.data.nodes, doc.wikiIds).map((w) => (
							<WikiChip key={w.id} node={w} onClick={() => actions.focusWiki(w.id, true)} />
						))}
						<StatusChip tone="ok">
							{t("memoryPage.v2.kb.memories", { count: doc.memoryIds.length })}
						</StatusChip>
					</div>
				</div>
			</div>
			<div className="v2-kn-doc-actions">
				<V2Button size="sm" onClick={() => actions.openReader(doc.id)}>
					{t("memoryPage.v2.kb.read")}
				</V2Button>
				<V2Button size="sm" onClick={() => void actions.antExtract(doc)}>
					{t("memoryPage.v2.kb.extract")}
				</V2Button>
				<TrashButton
					label={t("memoryPage.v2.delete.button")}
					title={canDelete ? t("memoryPage.v2.delete.trashDocHint") : t("memoryPage.v2.delete.unboundReason")}
					disabled={!canDelete}
					compact
					onClick={() => void actions.deleteVaultFile(doc.id, doc.title)}
				/>
			</div>
		</div>
	);
}

export function KnowledgeList({ view }: { view: KnView }) {
	const t = useT();
	if (view.vault.kind === "unconfigured") {
		return (
			<VaultOnboardingCard
				onBind={() => view.setVaultModal("bind")}
				onOpenTidyGuide={() => view.setVaultModal("tidy")}
			/>
		);
	}
	const docs = view.derived.docs;
	return (
		<>
			<CategoryBar view={view} />
			<ListHint
				text={t("memoryPage.v2.kb.hint")}
				count={t("memoryPage.v2.kb.count", { count: docs.length })}
			/>
			{docs.length === 0 ? (
				<div className="v2-kn-empty">{t("memoryPage.v2.kb.empty")}</div>
			) : (
				<div className="v2-kn-list">
					{docs.map((doc) => (
						<DocRow key={doc.id} view={view} doc={doc} />
					))}
				</div>
			)}
		</>
	);
}
