import { useT } from "../../i18n";
import type { WikiSubView } from "./types";
import type { KnView } from "./use-kn-view";
import { WikiGraph } from "./WikiGraph";

/** Wiki 网络层：图例 + 交互图谱 / 词条目录切换，下接图谱或目录。 */

const LEGEND = [
	{ key: "hub", dot: "hub" },
	{ key: "solid", dot: "ok" },
	{ key: "concept", dot: "accent" },
	{ key: "qc", dot: "warn" },
] as const;

const SUB_VIEWS: readonly WikiSubView[] = ["graph", "index"];

function WikiTopbar({ view }: { view: KnView }) {
	const t = useT();
	return (
		<div className="v2-kn-wiki-bar">
			<div className="v2-kn-legend">
				{LEGEND.map((item) => (
					<span key={item.key}>
						<span className="v2-kn-legend-dot" data-dot={item.dot} />
						{t(`memoryPage.v2.wiki.legend.${item.key}`)}
					</span>
				))}
			</div>
			<div className="v2-kn-pills is-small" role="tablist">
				{SUB_VIEWS.map((sub) => (
					<button
						key={sub}
						type="button"
						role="tab"
						aria-selected={view.nav.subView === sub}
						className={view.nav.subView === sub ? "is-on" : ""}
						onClick={() => view.patch({ subView: sub })}
					>
						{t(`memoryPage.v2.wiki.sub.${sub}`)}
					</button>
				))}
			</div>
		</div>
	);
}

function WikiIndex({ view }: { view: KnView }) {
	const t = useT();
	return (
		<div className="v2-kn-index">
			{view.derived.nodes.map((n) => (
				<div key={n.id} className="v2-kn-index-row">
					<div className="v2-kn-index-text">
						<div className="v2-kn-row">
							<span className="v2-kn-index-slug">[[{n.slug}]]</span>
							<span className="v2-kn-tag">{n.kind}</span>
							{n.tier === "hub" && <span className="v2-kn-tag">{t("memoryPage.v2.wiki.hubTag")}</span>}
							{n.solidified && <span className="v2-kn-ok-tag">{t("memoryPage.v2.wiki.solidTag")}</span>}
						</div>
						<p>{n.summary}</p>
					</div>
					<button type="button" className="v2-cap-btn" onClick={() => view.actions.focusWiki(n.id, false)}>
						{t("memoryPage.v2.wiki.viewLinks")}
					</button>
				</div>
			))}
		</div>
	);
}

export function WikiLayer({ view }: { view: KnView }) {
	return (
		<div className="v2-kn-wiki">
			<WikiTopbar view={view} />
			{view.nav.subView === "graph" ? <WikiGraph view={view} /> : <WikiIndex view={view} />}
		</div>
	);
}
