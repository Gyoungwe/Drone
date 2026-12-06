import { useT } from "../../i18n";
import type { WikiSubView } from "./types";
import type { KnView } from "./use-kn-view";
import { VaultOnboardingCard } from "./VaultOnboardingCard";
import { WikiFilterBar, WikiGroupedDirectory } from "./WikiCategorySidebar";
import { WikiGraph } from "./WikiGraph";

/** Wiki 网络层：图例 + 交互图谱 / 可折叠分类目录切换 + 多维分类标签筛选。 */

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

export function WikiLayer({ view }: { view: KnView }) {
	if (view.vault.kind === "unconfigured") {
		return (
			<VaultOnboardingCard
				onBind={() => view.setVaultModal("bind")}
				onOpenTidyGuide={() => view.setVaultModal("tidy")}
			/>
		);
	}
	return (
		<div className="v2-kn-wiki">
			<WikiTopbar view={view} />
			<WikiFilterBar view={view} />
			{view.nav.subView === "graph" ? <WikiGraph view={view} /> : <WikiGroupedDirectory view={view} />}
		</div>
	);
}
