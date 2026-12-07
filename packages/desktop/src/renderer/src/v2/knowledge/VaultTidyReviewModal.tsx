import type { VaultOverviewView } from "@drone/shared";
import { useEffect, useState } from "react";
import { getPi } from "../../api";
import { EditorialModal } from "../../components/ui/EditorialModal";
import { useT } from "../../i18n";
import { useSessionsStore } from "../../stores/sessions";
import { UnderlineTabs, V2Button } from "../primitives";
import { ModeBMigrationTab } from "./ModeBMigrationTab";
import { TidyPlanTab } from "./TidyPlanTab";
import { VaultHistoryTab } from "./VaultHistoryTab";
import { WikiReviewsTab } from "./WikiReviewsTab";

export type TidyTab = "tidy" | "mode-b" | "reviews" | "history";

export interface VaultTidyReviewModalProps {
	onClose: () => void;
	onMutated: () => void;
	onOpenBind: () => void;
	/** 打开时自动触发一次健康体检与整理方案 Diff 预览 */
	autoScan?: boolean;
	initialTab?: TidyTab;
	initialSourceVault?: string;
}

/** 存量知识库体检、整理方案实时 Diff 预览、模式 B 异构库纯知识迁移、Wiki 候选审核与变更撤销统一弹窗。 */
export function VaultTidyReviewModal({
	onClose,
	onMutated,
	onOpenBind,
	autoScan = false,
	initialTab = "tidy",
	initialSourceVault,
}: VaultTidyReviewModalProps) {
	const t = useT();
	const cwd = useSessionsStore((s) => s.cwd) || undefined;
	const [tab, setTab] = useState<TidyTab>(initialTab);
	const [revision, setRevision] = useState<number | null>(null);
	const [unbound, setUnbound] = useState(false);

	useEffect(() => {
		let live = true;
		void getPi()
			.knowledgeRead({ query: "overview", ...(cwd ? { cwd } : {}) })
			.then(
				(res) => {
					if (!live) return;
					const overview = res as VaultOverviewView;
					if (overview?.binding) {
						setRevision(overview.binding.revision);
						setUnbound(false);
					} else {
						setRevision(null);
						setUnbound(true);
					}
				},
				() => {
					if (live) setUnbound(true);
				},
			);
		return () => {
			live = false;
		};
	}, [cwd]);

	return (
		<EditorialModal
			open
			size="lg"
			title={t("memoryPage.v2.tidy.modalTitle")}
			subtitle={t("memoryPage.v2.tidy.modalSub")}
			onClose={onClose}
			testId="v2-kn-tidy-modal"
		>
			<div className="v2-kn-tidy-shell">
				<UnderlineTabs
					value={tab}
					ariaLabel={t("memoryPage.v2.tidy.tabsLabel")}
					tabs={[
						{ id: "tidy", label: t("memoryPage.v2.tidy.tabTidy") },
						{ id: "mode-b", label: t("memoryPage.v2.tidy.tabModeB") },
						{ id: "reviews", label: t("memoryPage.v2.tidy.tabReviews") },
						{ id: "history", label: t("memoryPage.v2.tidy.tabHistory") },
					]}
					onChange={setTab}
				/>
				{tab === "mode-b" ? (
					<ModeBMigrationTab cwd={cwd} initialSourceVault={initialSourceVault} onMutated={onMutated} />
				) : unbound ? (
					<div className="v2-kn-empty">
						<p>{t("memoryPage.v2.tidy.needBindHint")}</p>
						<V2Button
							size="sm"
							variant="primary"
							onClick={() => {
								onClose();
								onOpenBind();
							}}
						>
							{t("memoryPage.v2.vaultUi.onboardPickBtn")}
						</V2Button>
					</div>
				) : tab === "tidy" ? (
					<TidyPlanTab revision={revision} cwd={cwd} onMutated={onMutated} autoScan={autoScan} />
				) : tab === "reviews" ? (
					<WikiReviewsTab revision={revision} cwd={cwd} onMutated={onMutated} />
				) : (
					<VaultHistoryTab revision={revision} cwd={cwd} onMutated={onMutated} />
				)}
			</div>
		</EditorialModal>
	);
}
