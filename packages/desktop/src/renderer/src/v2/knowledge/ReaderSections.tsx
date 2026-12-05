import MarkdownRender from "markstream-react";
import { Fragment, type MouseEvent, useCallback, useEffect, useMemo, useRef } from "react";
import { getPi } from "../../api";
import { useT } from "../../i18n";
import { stripYamlFrontmatter } from "../../lib/format";
import { TranslationPopover } from "../literature/TranslationPopover";
import { useInlineTranslation } from "../literature/use-inline-translation";
import { PageRule } from "./KnParts";
import { HighlightStrip, SelectionFloatBar } from "./ReaderHighlightBar";
import type { AnnDataSummary, KbDocument, ReaderSection, WikiNode } from "./types";
import type { KnView } from "./use-kn-view";
import { useReaderHighlights } from "./use-reader-highlights";

/** 原知识阅读器正文：真实 Markdown 渲染（支持 `[[词条]]` / `[[词条|别名]]` 点击跳转）、划词高亮、CSV 表与 AnnData 摘要。 */

const WIKI_SCHEME = "drone-wiki://";
const WIKI_MARK = /(\[\[[^\]]+\]\])/g;

function normalizeBase(pathOrSlug: string): string {
	return pathOrSlug.trim().replace(/\.md$/i, "").split("/").pop()?.toLowerCase() ?? "";
}

function findWikiTarget(nodes: readonly WikiNode[], target: string): WikiNode | undefined {
	const needle = target.trim().toLowerCase();
	const base = normalizeBase(target);
	return nodes.find(
		(w) =>
			w.slug.toLowerCase() === needle ||
			w.id.toLowerCase() === needle ||
			normalizeBase(w.id) === base ||
			normalizeBase(w.slug) === base,
	);
}

const DANGEROUS_SCHEME = /^\s*(?:javascript|data|vbscript|file):/i;

function escapeMdLabel(text: string): string {
	return text.replaceAll(/[\\[\]]/g, "\\$&");
}

function encodeWikiTarget(target: string): string {
	return encodeURIComponent(target).replaceAll("(", "%28").replaceAll(")", "%29");
}

/** 将 Markdown 中的 `[[Target]]` / `[[Target|Label]]` 转为可点链接，跳过代码块与行内代码。 */
export function preprocessWikiLinks(text: string, highlight: boolean): string {
	const segments = text.split(/(```[\s\S]*?```|`[^`\n]+`)/g);
	return segments
		.map((seg, idx) => {
			if (idx % 2 === 1) return seg;
			return seg.replaceAll(
				/\[\[([^\]|\n]+)(?:\|([^\]\n]+))?\]\]/g,
				(_m, rawTarget: string, rawLabel?: string) => {
					const target = rawTarget.trim();
					const label = (rawLabel ?? target).trim();
					if (!highlight || !target || DANGEROUS_SCHEME.test(target)) return label;
					return `[${escapeMdLabel(label)}](${WIKI_SCHEME}${encodeWikiTarget(target)})`;
				},
			);
		})
		.join("");
}

/** 轻量行内 `[[词条]]` 渲染（供 CSV 质控备注等短文使用）。 */
export function RichText({ view, text }: { view: KnView; text: string }) {
	const t = useT();
	const parts = text.split(WIKI_MARK);
	return (
		<>
			{parts.map((part, idx) => {
				const key = `${idx}:${part}`;
				const inner = /^\[\[([^\]]+)\]\]$/.exec(part)?.[1];
				if (inner === undefined) return <Fragment key={key}>{part}</Fragment>;
				const [rawTarget, rawLabel] = inner.split("|");
				const targetName = (rawTarget ?? "").trim();
				const label = (rawLabel ?? targetName).trim();
				if (!view.nav.highlight) return <Fragment key={key}>{label}</Fragment>;
				const target = findWikiTarget(view.data.nodes, targetName);
				if (!target) return <strong key={key}>{label}</strong>;
				return (
					<button
						key={key}
						type="button"
						className="v2-kn-wikilink"
						title={t("memoryPage.v2.reader.jumpWiki", { slug: target.slug })}
						onClick={() => view.actions.focusWiki(target.id, true)}
					>
						{label}
					</button>
				);
			})}
		</>
	);
}

function MarkdownPassage({
	view,
	doc,
	section,
	onOpenPdf,
}: {
	view: KnView;
	doc: KbDocument;
	section: ReaderSection;
	onOpenPdf?: (pdfPath: string) => void;
}) {
	const t = useT();
	const processed = useMemo(
		() => preprocessWikiLinks(stripYamlFrontmatter(section.text), view.nav.highlight),
		[section.text, view.nav.highlight],
	);
	const handleLink = useCallback(
		(href: string) => {
			if (href.startsWith(WIKI_SCHEME)) {
				let target = "";
				try {
					target = decodeURIComponent(href.slice(WIKI_SCHEME.length));
				} catch {
					return;
				}
				const node = findWikiTarget(view.data.nodes, target);
				if (node) {
					view.actions.focusWiki(node.id, true);
					return;
				}
				const base = normalizeBase(target);
				const matchedDoc = view.data.docs.find(
					(d) => d.id.toLowerCase() === target.toLowerCase() || normalizeBase(d.id) === base,
				);
				if (matchedDoc) view.actions.openReader(matchedDoc.id);
				return;
			}
			if (/^https?:\/\//i.test(href)) {
				void getPi().openExternal(href);
				return;
			}
			if (DANGEROUS_SCHEME.test(href) || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(href)) return;
			const cleanPdf = href.split("#")[0]?.split("?")[0] ?? "";
			if (cleanPdf.toLowerCase().endsWith(".pdf") && onOpenPdf) {
				onOpenPdf(cleanPdf);
			}
		},
		[onOpenPdf, view.actions, view.data.docs, view.data.nodes],
	);
	const handleClick = useCallback(
		(event: MouseEvent<HTMLDivElement>) => {
			const target = event.target instanceof Element ? event.target.closest("a[href]") : null;
			if (!(target instanceof HTMLAnchorElement)) return;
			const href = target.getAttribute("href");
			if (!href) return;
			event.preventDefault();
			event.stopPropagation();
			handleLink(href);
		},
		[handleLink],
	);
	return (
		<div className="v2-kn-passage" data-cited={section.cited || undefined} data-page-range={section.page}>
			<div className="v2-kn-passage-head">
				<span>{section.heading}</span>
				<button
					type="button"
					className="v2-kn-cite"
					onClick={() => void view.actions.citePassage(doc, section.text, section.page)}
				>
					{t("memoryPage.v2.reader.cite")}
				</button>
			</div>
			<div className="v2-kn-md-body markdown-body select-text">
				<MarkdownRender
					content={processed}
					onClick={handleClick}
					final
					fade={false}
					deferNodesUntilVisible={false}
				/>
			</div>
		</div>
	);
}

export function SectionList({
	view,
	doc,
	sections,
	onOpenPdf,
}: {
	view: KnView;
	doc: KbDocument;
	sections: ReaderSection[];
	onOpenPdf?: (pdfPath: string) => void;
}) {
	const containerRef = useRef<HTMLDivElement>(null);
	const hl = useReaderHighlights(doc.id, containerRef, sections[0]?.page ?? "MD", sections.length);
	const translation = useInlineTranslation({ title: doc.title });
	useEffect(() => {
		void doc.id;
		translation.close();
	}, [doc.id, translation.close]);
	return (
		<div ref={containerRef} className="v2-kn-sections">
			<SelectionFloatBar
				selection={hl.selection}
				doc={doc}
				view={view}
				onHighlight={hl.addHighlight}
				onClear={hl.clearSelection}
				onTranslate={(sel, mode) => translation.translate(sel, mode)}
			/>
			<TranslationPopover
				state={translation.active}
				onClose={translation.close}
				onRetry={translation.retry}
				onSaveMemory={({ sourceText, pageOrRange, result }) => {
					void view.actions.saveSelectionMemory(doc, `${sourceText}\n\n${result.translation}`, pageOrRange);
				}}
			/>
			<HighlightStrip highlights={hl.highlights} doc={doc} view={view} onRemove={hl.removeHighlight} />
			{sections.map((sec) => (
				<Fragment key={`${sec.page}:${sec.heading}`}>
					<PageRule label={sec.page} />
					<MarkdownPassage view={view} doc={doc} section={sec} onOpenPdf={onOpenPdf} />
				</Fragment>
			))}
		</div>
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
				<div className="v2-kn-passage" data-cited>
					<div className="v2-kn-passage-head">
						<span>{doc.csvNote.heading}</span>
						<button
							type="button"
							className="v2-kn-cite"
							onClick={() => void view.actions.citePassage(doc, doc.csvNote?.quote ?? "", "CSV")}
						>
							{t("memoryPage.v2.reader.cite")}
						</button>
					</div>
					<p>
						<RichText view={view} text={doc.csvNote.text} />
					</p>
				</div>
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
