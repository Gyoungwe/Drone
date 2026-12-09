import { useT } from "../../i18n";
import { StreamBar } from "../settings/parts";
import { WorkbenchShell } from "../shell/WorkbenchShell";
import { DocReader } from "./DocReader";
import { InspectorBody, InspectorHeader } from "./Inspector";
import { KnowledgeCapabilitiesStrip } from "./KnowledgeCapabilitiesStrip";
import { KnowledgeList } from "./KnowledgeList";
import { MemoryLayer } from "./MemoryLayer";
import { LayerToolbar, PageHead } from "./PageHead";
import type { CognitiveLayer } from "./types";
import { type KnView, useKnView } from "./use-kn-view";
import { VaultBindModal } from "./VaultBindModal";
import { VaultCategoriesModal } from "./VaultCategoriesModal";
import { VaultDeepContentTidyModal } from "./VaultDeepContentTidyModal";
import { VaultPostBindModal } from "./VaultPostBindModal";
import { VaultTidyReviewModal } from "./VaultTidyReviewModal";
import { WikiLayer } from "./WikiLayer";
import "../settings/settings.css";
import "../skills/skills.css";
import "./knowledge.css";
import "./knowledge-reader.css";
import "./knowledge-pdf.css";
import "./knowledge-graph.css";
import "./knowledge-svg.css";
import "./knowledge-panels.css";
import "./knowledge-memory-inspector.css";
import "./knowledge-vault-ui.css";
import "./knowledge-mode-b.css";
import "./knowledge-deep-tidy.css";

/**
 * V2「知识与记忆」三层工作台：统一挂在 WorkbenchShell 下（14px 圆角主框 + 自适应右侧关联溯源栏，无半透明蒙层）。
 */

function LayerBody({ view }: { view: KnView }) {
	if (view.nav.layer === "wiki") return <WikiLayer view={view} />;
	if (view.nav.layer === "memory") return <MemoryLayer view={view} />;
	const doc = view.derived.readingDoc;
	return doc ? <DocReader view={view} doc={doc} /> : <KnowledgeList view={view} />;
}

export function KnowledgeMemoryView({ initialLayer = "wiki" }: { initialLayer?: CognitiveLayer }) {
	const t = useT();
	const view = useKnView(initialLayer);
	return (
		<WorkbenchShell
			testId="knowledge-memory-view"
			className="v2-kn"
			sideLabel={t("memoryPage.v2.inspector.label")}
			sideOpen={view.sideOpen}
			onSideOpenChange={view.setSideOpen}
			sideHeader={<InspectorHeader view={view} />}
			side={<InspectorBody view={view} />}
		>
			<main className="v2-kn-sheet">
				<div className="v2-kn-col">
					<PageHead view={view} />
					<LayerToolbar view={view} />
					<KnowledgeCapabilitiesStrip view={view} />
					<div className="v2-kn-stream">
						<StreamBar active={view.nav.streaming} />
					</div>
					<LayerBody view={view} />
				</div>
			</main>
			{view.vaultModal === "bind" && (
				<VaultBindModal
					onClose={() => view.setVaultModal(null)}
					onBound={(vaultPath) => {
						view.refreshVault();
						view.openPostBind(vaultPath);
					}}
				/>
			)}
			{view.vaultModal === "post-bind" && (
				<VaultPostBindModal
					vaultPath={view.postBindVaultPath}
					onClose={() => view.setVaultModal(null)}
					onMutated={() => view.refreshVault()}
					onEnterTidy={() => view.openTidy({ autoScan: true, initialTab: "tidy" })}
					onEnterModeB={() => view.openTidy({ initialTab: "mode-b", sourceVault: view.postBindVaultPath })}
				/>
			)}
			{view.vaultModal === "tidy" && (
				<VaultTidyReviewModal
					onClose={() => view.setVaultModal(null)}
					onMutated={() => view.refreshVault()}
					onOpenBind={() => view.setVaultModal("bind")}
					autoScan={view.tidyAutoScan}
					initialTab={view.tidyInitialTab}
					initialSourceVault={view.modeBSourceVault}
				/>
			)}
			{view.vaultModal === "deep-tidy" && (
				<VaultDeepContentTidyModal
					docs={view.data.docs}
					categories={view.categoriesState?.categories}
					cwd={view.memory.cwd}
					onClose={() => view.setVaultModal(null)}
				/>
			)}
			{view.vaultModal === "categories" && (
				<VaultCategoriesModal
					categoriesState={view.categoriesState ?? null}
					bindingRevision={view.bindingRevision ?? null}
					cwd={view.memory.cwd}
					onClose={() => view.setVaultModal(null)}
					onMutated={(info) => {
						if (info?.removedCategoryId && view.nav.wikiCat === info.removedCategoryId) {
							view.patch({ wikiCat: "all", wikiExpandAll: false });
						}
						view.refreshVault();
					}}
				/>
			)}
		</WorkbenchShell>
	);
}
