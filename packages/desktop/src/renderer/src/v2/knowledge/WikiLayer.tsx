import { useT } from "../../i18n";
import { V2Button } from "../primitives";
import type { WikiSubView } from "./types";
import type { KnView } from "./use-kn-view";
import { VaultOnboardingCard } from "./VaultOnboardingCard";
import { WikiFilterBar, WikiGroupedDirectory } from "./WikiCategorySidebar";
import { WikiGraph } from "./WikiGraph";

/** Wiki 网络层：单行分类/标签筛选 + 画布顶角视图切换（图谱 / 词条目录）。 */

const SUB_VIEWS: readonly WikiSubView[] = ["graph", "index"];

export function WikiViewSwitch({ view }: { view: KnView }) {
	const t = useT();
	return (
		<div
			className="v2-kn-wiki-view-switch"
			role="toolbar"
			aria-label={t("memoryPage.v2.wiki.viewSwitchLabel")}
			data-testid="wiki-view-switch"
		>
			{SUB_VIEWS.map((sub) => (
				<V2Button
					key={sub}
					size="xs"
					variant={view.nav.subView === sub ? "primary" : "ghost"}
					aria-pressed={view.nav.subView === sub}
					onClick={() => view.patch({ subView: sub })}
				>
					{t(`memoryPage.v2.wiki.sub.${sub}`)}
				</V2Button>
			))}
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
			<WikiFilterBar
				view={view}
				onManageCategories={() => view.setVaultModal("categories")}
				trailing={view.nav.subView === "index" ? <WikiViewSwitch view={view} /> : null}
			/>
			{view.nav.subView === "graph" ? (
				<WikiGraph view={view} cornerToggle={<WikiViewSwitch view={view} />} />
			) : (
				<WikiGroupedDirectory view={view} />
			)}
		</div>
	);
}
