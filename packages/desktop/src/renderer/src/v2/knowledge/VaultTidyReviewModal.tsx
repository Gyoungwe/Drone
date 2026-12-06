import type { VaultOverviewView } from "@drone/shared";
import { useEffect, useState } from "react";
import { getPi } from "../../api";
import { EditorialModal } from "../../components/ui/EditorialModal";
import { useT } from "../../i18n";
import { useSessionsStore } from "../../stores/sessions";
import { Segmented } from "../settings/parts";
import { TidyPlanTab } from "./TidyPlanTab";
import { VaultHistoryTab } from "./VaultHistoryTab";
import { WikiReviewsTab } from "./WikiReviewsTab";

type TidyTab = "tidy" | "reviews" | "history";

export interface VaultTidyReviewModalProps {
	onClose: () => void;
	onMutated: () => void;
	onOpenBind: () => void;
	/** 打开时自动触发一次健康体检与整理方案 Diff 预览 */
	autoScan?: boolean;
	initialTab?: TidyTab;
}

/** 存量知识库体检、整理方案实时 Diff 预览、Wiki 候选审核与变更撤销统一弹窗。 */
export function VaultTidyReviewModal({
	onClose,
	onMutated,
	onOpenBind,
	autoScan = false,
	initialTab = "tidy",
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
				<Segmented
					value={tab}
					label={t("memoryPage.v2.tidy.tabsLabel")}
					options={[
						{ value: "tidy", label: t("memoryPage.v2.tidy.tabTidy") },
						{ value: "reviews", label: t("memoryPage.v2.tidy.tabReviews") },
						{ value: "history", label: t("memoryPage.v2.tidy.tabHistory") },
					]}
					onChange={setTab}
				/>
				{unbound ? (
					<div className="v2-kn-empty">
						<p>{t("memoryPage.v2.tidy.needBindHint")}</p>
						<button
							type="button"
							className="v2-cap-btn is-primary"
							onClick={() => {
								onClose();
								onOpenBind();
							}}
						>
							{t("memoryPage.v2.vaultUi.onboardPickBtn")}
						</button>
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
