import { useT } from "../../i18n";
import { Segmented } from "../primitives";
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
			<Segmented
				size="sm"
				label={t("memoryPage.v2.wiki.filterLabel")}
				value={view.nav.subView}
				options={SUB_VIEWS.map((sub) => ({
					value: sub,
					label: t(`memoryPage.v2.wiki.sub.${sub}`),
				}))}
				onChange={(subView) => view.patch({ subView })}
			/>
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
