import { useState } from "react";
import { cleanBotText } from "../../components/bots/BotText";
import { useT } from "../../i18n";
import { V2Button } from "../primitives";
import { GroupHead, MemoryQuote, pickAll, TrashButton, WikiChip } from "./KnParts";
import { MemoryInspectorPane } from "./MemoryInspectorPane";
import { MemoryProposalBanner } from "./MemoryProposalBanner";
import type { KbDocument, WikiNode } from "./types";
import type { KnView } from "./use-kn-view";
import { entryKey } from "./use-memory-layer";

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
		<V2Button
			size="sm"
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
		</V2Button>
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
				<V2Button size="sm" onClick={() => view.actions.openReader(doc.id)}>
					{t("memoryPage.v2.inspector.openReader")}
				</V2Button>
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
					<V2Button size="sm" variant="primary" onClick={() => void view.actions.antExtract(doc)}>
						{t("memoryPage.v2.inspector.antWrite")}
					</V2Button>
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
					<V2Button size="sm" variant="primary" onClick={() => void view.actions.solidifyNode(node)}>
						{t(node.solidified ? "memoryPage.v2.inspector.solidifyMore" : "memoryPage.v2.inspector.solidify")}
					</V2Button>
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
	const isMemory = view.nav.layer === "memory";
	const mem = view.inspectedMemory;
	const { inspectedDoc: doc, inspectedWiki: wiki } = view.derived;
	const dot = isMemory
		? mem?.claim === "fact"
			? "ok"
			: "accent"
		: doc
			? "accent"
			: wiki?.solidified
				? "ok"
				: "accent";
	const memScope = mem
		? t(mem.layer === "project" ? "memoryPage.layer.projectShort" : "memoryPage.layer.global")
		: "";
	const title = isMemory
		? mem
			? `${memScope} · ${cleanBotText(mem.title, true)}`
			: t("memoryPage.v2.inspector.memoryTitle")
		: doc
			? doc.title
			: wiki
				? `[[${wiki.slug}]]`
				: t("memoryPage.v2.inspector.label");
	const badge = isMemory ? t("memoryPage.v2.inspector.memoryTitle") : t("memoryPage.v2.inspector.sync");
	return (
		<>
			<div className="v2-kn-aside-title" title={title}>
				<span className="v2-kn-legend-dot" data-dot={dot} />
				<span>{title}</span>
			</div>
			<span className="v2-kn-aside-sync">{badge}</span>
		</>
	);
}

function MemoryInspectorBody({ view }: { view: KnView }) {
	const t = useT();
	const [proposalCount, setProposalCount] = useState(0);
	const entry = view.inspectedMemory;
	return (
		<div className="v2-kn-aside-body">
			<div className="v2-kn-insp-proposals" data-testid="v2-kn-inspector-proposals">
				<MemoryProposalBanner
					cwd={view.memory.cwd}
					compact
					onAccepted={() => view.memory.page.reload()}
					onCountChange={setProposalCount}
				/>
			</div>
			{entry ? (
				<MemoryInspectorPane
					key={entryKey(entry)}
					entry={entry}
					memory={view.memory}
					onPickSource={view.pickMemorySource}
				/>
			) : proposalCount === 0 ? (
				<p className="v2-kn-mem-empty" data-testid="v2-kn-mem-empty">
					{t("memoryPage.v2.inspector.memoryEmpty")}
				</p>
			) : null}
		</div>
	);
}

export function InspectorBody({ view }: { view: KnView }) {
	if (view.nav.layer === "memory") {
		return <MemoryInspectorBody view={view} />;
	}
	const { inspectedDoc: doc, inspectedWiki: wiki } = view.derived;
	return (
		<div className="v2-kn-aside-body">
			{doc ? <DocInspector view={view} doc={doc} /> : wiki && <WikiInspector view={view} node={wiki} />}
		</div>
	);
}
