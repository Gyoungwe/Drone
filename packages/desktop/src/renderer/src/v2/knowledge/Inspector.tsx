import { useT } from "../../i18n";
import { GroupHead, MemoryQuote, pickAll, TrashButton, WikiChip } from "./KnParts";
import type { KbDocument, WikiNode } from "./types";
import type { KnView } from "./use-kn-view";

/** 右侧关联溯源栏：选中资料时看出处、抽取的词条与提炼的记忆；否则看当前词条的定义、链接、出处与记忆。 */

function ExternalOpenButton({
	vaultReady,
	isPdf,
	onClick,
}: {
	vaultReady: boolean;
	isPdf?: boolean;
	onClick: () => void;
}) {
	const t = useT();
	return (
		<button
			type="button"
			className="v2-cap-btn is-small"
			disabled={!vaultReady}
			title={
				vaultReady
					? t(isPdf ? "memoryPage.v2.reader.openDefaultHint" : "memoryPage.v2.reader.openExternalHint")
					: t("memoryPage.v2.reader.openExternalUnbound")
			}
			data-testid="kn-inspector-open-external"
			onClick={onClick}
		>
			{t("memoryPage.v2.reader.openExternal")}
		</button>
	);
}

function DocSource({ view, doc }: { view: KnView; doc: KbDocument }) {
	const t = useT();
	const reading = view.nav.layer === "knowledge" && view.nav.readingDocId === doc.id;
	return (
		<section className="v2-kn-insp-group">
			<GroupHead label={t("memoryPage.v2.inspector.docInfo")} count={doc.ext} />
			<div className="v2-kn-insp-meta">{doc.meta}</div>
			<blockquote className="v2-kn-excerpt">{doc.excerpt}</blockquote>
			{reading ? (
				<span className="v2-kn-reading">{t("memoryPage.v2.inspector.readingNow")}</span>
			) : (
				<button type="button" className="v2-cap-btn" onClick={() => view.actions.openReader(doc.id)}>
					{t("memoryPage.v2.inspector.openReader")}
				</button>
			)}
		</section>
	);
}

function DocInspector({ view, doc }: { view: KnView; doc: KbDocument }) {
	const t = useT();
	const memories = pickAll(view.data.memories, doc.memoryIds);
	return (
		<>
			<DocSource view={view} doc={doc} />
			<section className="v2-kn-insp-group">
				<GroupHead label={t("memoryPage.v2.inspector.docWiki")} count={doc.wikiIds.length} />
				<div className="v2-kn-chips">
					{pickAll(view.data.nodes, doc.wikiIds).map((w) => (
						<WikiChip key={w.id} node={w} onClick={() => view.actions.focusWiki(w.id, true)} />
					))}
				</div>
			</section>
			<section className="v2-kn-insp-group is-last">
				<GroupHead label={t("memoryPage.v2.inspector.docMemories")} count={doc.memoryIds.length} />
				{memories.length === 0 ? (
					<div className="v2-kn-faint">{t("memoryPage.v2.inspector.noMemory")}</div>
				) : (
					memories.map((m) => <MemoryQuote key={m.id} memory={m} />)
				)}
				<div className="v2-kn-row">
					<button
						type="button"
						className="v2-cap-btn is-primary is-round"
						onClick={() => void view.actions.antExtract(doc)}
					>
						{t("memoryPage.v2.inspector.antWrite")}
					</button>
					<ExternalOpenButton
						vaultReady={view.vault.kind === "ready"}
						isPdf={doc.ext === "PDF"}
						onClick={() => void view.actions.openInExternalEditor(doc.id, { openDefault: doc.ext === "PDF" })}
					/>
					<TrashButton
						label={t("memoryPage.v2.delete.button")}
						title={
							view.vault.kind === "ready"
								? t("memoryPage.v2.delete.trashDocHint")
								: t("memoryPage.v2.delete.unboundReason")
						}
						disabled={view.vault.kind !== "ready"}
						compact
						onClick={() => void view.actions.deleteVaultFile(doc.id, doc.title)}
					/>
				</div>
			</section>
		</>
	);
}

function WikiSources({ view, node }: { view: KnView; node: WikiNode }) {
	const t = useT();
	return (
		<section className="v2-kn-insp-group">
			<GroupHead
				label={t("memoryPage.v2.inspector.sources")}
				count={t("memoryPage.v2.inspector.sourceCount", { count: node.docIds.length })}
			/>
			{pickAll(view.data.docs, node.docIds).map((doc) => (
				<button
					key={doc.id}
					type="button"
					className="v2-kn-source"
					onClick={() => view.actions.openReader(doc.id)}
				>
					<span className="v2-kn-source-title">{doc.title}</span>
					<span className="v2-kn-source-meta">{doc.meta}</span>
				</button>
			))}
		</section>
	);
}

function WikiInspector({ view, node }: { view: KnView; node: WikiNode }) {
	const t = useT();
	return (
		<>
			<section className="v2-kn-insp-group">
				<GroupHead label={t("memoryPage.v2.inspector.definition")} count={node.kind} />
				<p className="v2-kn-definition">{node.summary}</p>
			</section>
			<section className="v2-kn-insp-group">
				<GroupHead label={t("memoryPage.v2.inspector.links")} count={node.relatedIds.length} />
				<div className="v2-kn-chips">
					{pickAll(view.data.nodes, node.relatedIds).map((nb) => (
						<WikiChip key={nb.id} node={nb} onClick={() => view.actions.focusWiki(nb.id, false)} />
					))}
				</div>
			</section>
			<WikiSources view={view} node={node} />
			<section className="v2-kn-insp-group is-last">
				<GroupHead
					label={t("memoryPage.v2.inspector.wikiMemories")}
					count={t("memoryPage.v2.inspector.memoryCount", { count: node.memoryIds.length })}
				/>
				{pickAll(view.data.memories, node.memoryIds).map((m) => (
					<MemoryQuote key={m.id} memory={m} />
				))}
				<div className="v2-kn-row">
					<button
						type="button"
						className="v2-cap-btn is-primary is-round"
						onClick={() => void view.actions.solidifyNode(node)}
					>
						{t(node.solidified ? "memoryPage.v2.inspector.solidifyMore" : "memoryPage.v2.inspector.solidify")}
					</button>
					<ExternalOpenButton
						vaultReady={view.vault.kind === "ready"}
						onClick={() => void view.actions.openInExternalEditor(node.id)}
					/>
					<TrashButton
						label={t("memoryPage.v2.delete.button")}
						title={
							view.vault.kind === "ready"
								? t("memoryPage.v2.delete.trashWikiHint")
								: t("memoryPage.v2.delete.unboundReason")
						}
						disabled={view.vault.kind !== "ready"}
						compact
						onClick={() => void view.actions.deleteVaultFile(node.id, node.slug)}
					/>
				</div>
			</section>
		</>
	);
}

export function InspectorHeader({ view }: { view: KnView }) {
	const t = useT();
	const { inspectedDoc: doc, inspectedWiki: wiki } = view.derived;
	const dot = doc ? "accent" : wiki?.solidified ? "ok" : "accent";
	return (
		<>
			<div className="v2-kn-aside-title">
				<span className="v2-kn-legend-dot" data-dot={dot} />
				<span>{doc ? doc.title : `[[${wiki?.slug ?? ""}]]`}</span>
			</div>
			<span className="v2-kn-aside-sync">{t("memoryPage.v2.inspector.sync")}</span>
		</>
	);
}

export function InspectorBody({ view }: { view: KnView }) {
	const { inspectedDoc: doc, inspectedWiki: wiki } = view.derived;
	return (
		<div className="v2-kn-aside-body">
			{doc ? <DocInspector view={view} doc={doc} /> : wiki && <WikiInspector view={view} node={wiki} />}
		</div>
	);
}
