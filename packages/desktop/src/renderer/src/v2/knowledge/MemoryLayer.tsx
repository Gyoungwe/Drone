import { useT } from "../../i18n";
import { ListHint, WikiChip } from "./KnParts";
import type { LinkedMemory } from "./types";
import type { KnView } from "./use-kn-view";

/** 记忆层：高浓度结晶的规则与结论，每条可反向溯源到 Wiki 词条与原始资料。 */

function MemoryRow({ view, memory }: { view: KnView; memory: LinkedMemory }) {
	const t = useT();
	const wiki = view.data.nodes.find((n) => n.id === memory.wikiId);
	const doc = view.data.docs.find((d) => d.id === memory.docId);
	return (
		<div className="v2-kn-memory">
			<div className="v2-kn-memory-text">{memory.content}</div>
			<div className="v2-kn-memory-meta">
				<span className="v2-kn-ok-tag">{memory.category}</span>
				{wiki && (
					<WikiChip
						node={wiki}
						label={t("memoryPage.v2.memory.from", { slug: wiki.slug })}
						onClick={() => view.actions.focusWiki(wiki.id, true)}
					/>
				)}
				{doc && (
					<button type="button" className="v2-kn-link" onClick={() => view.actions.openReader(doc.id)}>
						{t("memoryPage.v2.memory.openSource")}
					</button>
				)}
				<span className="v2-kn-mono">{t("memoryPage.v2.memory.recalled", { count: memory.recalled })}</span>
			</div>
		</div>
	);
}

export function MemoryLayer({ view }: { view: KnView }) {
	const t = useT();
	const memories = view.derived.memories;
	return (
		<>
			<ListHint
				text={t("memoryPage.v2.memory.hint")}
				count={t("memoryPage.v2.memory.count", { count: memories.length })}
			/>
			<div className="v2-kn-list">
				{memories.map((m) => (
					<MemoryRow key={m.id} view={view} memory={m} />
				))}
			</div>
		</>
	);
}
