import { useT } from "../../i18n";
import { AnnDataBody, CsvBody, SectionList } from "./ReaderSections";
import type { KbDocument, ReaderSection } from "./types";
import type { KnView } from "./use-kn-view";

/** 原知识阅读器（只读溯源）：顶栏（返回 / 类型 / 高亮与字号开关 / 蚂蚁提炼）+ 专著式正文。 */

function ReaderTopbar({ view, doc }: { view: KnView; doc: KbDocument }) {
	const t = useT();
	const { nav, patch } = view;
	return (
		<div className="v2-kn-reader-bar">
			<div className="v2-kn-row">
				<button type="button" className="v2-cap-btn is-small" onClick={() => patch({ readingDocId: null })}>
					{t("memoryPage.v2.reader.back")}
				</button>
				<span className="v2-kn-ext">{doc.ext}</span>
				<span className="v2-kn-dim">{t("memoryPage.v2.reader.mode")}</span>
			</div>
			<div className="v2-kn-row">
				<button
					type="button"
					className="v2-cap-btn is-small"
					aria-pressed={nav.highlight}
					onClick={() => patch((n) => ({ highlight: !n.highlight }))}
				>
					{t(nav.highlight ? "memoryPage.v2.reader.highlightOn" : "memoryPage.v2.reader.highlightOff")}
				</button>
				<button
					type="button"
					className="v2-cap-btn is-small"
					aria-pressed={nav.comfort}
					onClick={() => patch((n) => ({ comfort: !n.comfort }))}
				>
					{t(nav.comfort ? "memoryPage.v2.reader.fontComfort" : "memoryPage.v2.reader.fontStandard")}
				</button>
				<button
					type="button"
					className="v2-cap-btn is-primary is-small is-pill"
					onClick={() => view.actions.antExtract(doc)}
				>
					{t("memoryPage.v2.reader.extract")}
				</button>
			</div>
		</div>
	);
}

function ReaderHeader({ doc }: { doc: KbDocument }) {
	const t = useT();
	return (
		<header className="v2-kn-reader-header">
			<h2>{doc.title}</h2>
			<div className="v2-kn-reader-meta">
				<span>{doc.meta}</span>
				<span>·</span>
				<span>{t("memoryPage.v2.reader.linkedWiki", { count: doc.wikiIds.length })}</span>
				<span>·</span>
				<span>{t("memoryPage.v2.reader.memories", { count: doc.memoryIds.length })}</span>
			</div>
		</header>
	);
}

function ReaderBody({ view, doc }: { view: KnView; doc: KbDocument }) {
	const t = useT();
	if (doc.ext === "CSV" && doc.csvColumns && doc.csvRows) return <CsvBody view={view} doc={doc} />;
	if (doc.ext === "H5AD" && doc.anndata) return <AnnDataBody view={view} doc={doc} ann={doc.anndata} />;
	if (doc.ext === "CSV" || doc.ext === "H5AD") return null;
	const fallback: ReaderSection[] = [
		{
			page: t("memoryPage.v2.reader.excerptPage"),
			heading: t("memoryPage.v2.reader.excerptHeading"),
			cited: true,
			text: doc.excerpt,
		},
	];
	return <SectionList view={view} doc={doc} sections={doc.readerSections ?? fallback} />;
}

export function DocReader({ view, doc }: { view: KnView; doc: KbDocument }) {
	return (
		<div className="v2-kn-reader" data-testid="kn-reader">
			<ReaderTopbar view={view} doc={doc} />
			<article className="v2-kn-article" data-comfort={view.nav.comfort || undefined}>
				<ReaderHeader doc={doc} />
				<ReaderBody view={view} doc={doc} />
			</article>
		</div>
	);
}
