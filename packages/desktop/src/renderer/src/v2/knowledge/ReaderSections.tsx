import { Fragment } from "react";
import { useT } from "../../i18n";
import { PageRule } from "./KnParts";
import type { AnnDataSummary, KbDocument, ReaderSection, WikiNode } from "./types";
import type { KnView } from "./use-kn-view";

/** 原知识阅读器正文：`[[词条]]` 高亮可跳转、可摘录段落、CSV 表、AnnData 摘要与专著式分节。 */

const WIKI_MARK = /(\[\[[^\]]+\]\])/g;

/** 带 `[[词条]]` 的正文：开高亮时可点的虚线词条跳到 Wiki，关时只留文字；找不到词条则加粗。 */
export function RichText({ view, text }: { view: KnView; text: string }) {
	const t = useT();
	const parts = text.split(WIKI_MARK);
	return (
		<>
			{parts.map((part, idx) => {
				const key = `${idx}:${part}`;
				const slug = /^\[\[([^\]]+)\]\]$/.exec(part)?.[1];
				if (slug === undefined) return <Fragment key={key}>{part}</Fragment>;
				if (!view.nav.highlight) return <Fragment key={key}>{slug}</Fragment>;
				const target = view.data.nodes.find((w: WikiNode) => w.slug === slug);
				if (!target) return <strong key={key}>{slug}</strong>;
				return (
					<button
						key={key}
						type="button"
						className="v2-kn-wikilink"
						title={t("memoryPage.v2.reader.jumpWiki", { slug: target.slug })}
						onClick={() => view.actions.focusWiki(target.id, true)}
					>
						{slug}
					</button>
				);
			})}
		</>
	);
}

function CiteButton({ onClick }: { onClick: () => void }) {
	const t = useT();
	return (
		<button type="button" className="v2-kn-cite" onClick={onClick}>
			{t("memoryPage.v2.reader.cite")}
		</button>
	);
}

/** 一个可摘录的段落块：被引用段落（cited）用琥珀底标出。 */
export function PassageBlock(props: {
	view: KnView;
	doc: KbDocument;
	heading: string;
	text: string;
	quote: string;
	cited?: boolean;
}) {
	const { view, doc } = props;
	return (
		<div className="v2-kn-passage" data-cited={props.cited || undefined}>
			<div className="v2-kn-passage-head">
				<span>{props.heading}</span>
				<CiteButton onClick={() => view.actions.citePassage(doc, props.quote)} />
			</div>
			<p>
				<RichText view={view} text={props.text} />
			</p>
		</div>
	);
}

export function SectionList({
	view,
	doc,
	sections,
}: {
	view: KnView;
	doc: KbDocument;
	sections: ReaderSection[];
}) {
	return (
		<>
			{sections.map((sec) => (
				<Fragment key={`${sec.page}:${sec.heading}`}>
					<PageRule label={sec.page} />
					<PassageBlock
						view={view}
						doc={doc}
						heading={sec.heading}
						text={sec.text}
						quote={sec.text}
						cited={sec.cited}
					/>
				</Fragment>
			))}
		</>
	);
}

export function CsvBody({ view, doc }: { view: KnView; doc: KbDocument }) {
	const t = useT();
	const columns = doc.csvColumns ?? [];
	return (
		<>
			<PageRule label={t("memoryPage.v2.reader.csvPreview")} />
			<div className="v2-kn-table-wrap">
				<table className="v2-kn-table">
					<thead>
						<tr>
							{columns.map((col) => (
								<th key={col}>{col}</th>
							))}
						</tr>
					</thead>
					<tbody>
						{(doc.csvRows ?? []).map((row) => (
							<tr key={row.vals.join("|")} data-warn={row.warn || undefined}>
								{row.vals.map((val, c) => (
									<td key={columns[c] ?? c}>{val}</td>
								))}
							</tr>
						))}
					</tbody>
				</table>
			</div>
			{doc.csvNote && (
				<PassageBlock
					view={view}
					doc={doc}
					heading={doc.csvNote.heading}
					text={doc.csvNote.text}
					quote={doc.csvNote.quote}
					cited
				/>
			)}
		</>
	);
}

function AnnStats({ ann }: { ann: AnnDataSummary }) {
	const t = useT();
	const cells = [
		{ key: "dims", value: ann.dims, tone: "" },
		{ key: "samples", value: ann.samples, tone: "" },
		{ key: "qcRule", value: ann.qcRule, tone: "ok" },
		{ key: "layers", value: ann.layers, tone: "soft" },
	] as const;
	return (
		<div className="v2-kn-stats">
			{cells.map((cell) => (
				<div key={cell.key} className="v2-kn-stat">
					<span className="v2-kn-stat-label">{t(`memoryPage.v2.reader.ann.${cell.key}`)}</span>
					<span className="v2-kn-stat-value" data-tone={cell.tone || undefined}>
						{cell.value}
					</span>
				</div>
			))}
		</div>
	);
}

export function AnnDataBody({ view, doc, ann }: { view: KnView; doc: KbDocument; ann: AnnDataSummary }) {
	const t = useT();
	return (
		<>
			<PageRule label={t("memoryPage.v2.reader.annPreview")} />
			<AnnStats ann={ann} />
			<SectionList view={view} doc={doc} sections={ann.notes} />
		</>
	);
}
