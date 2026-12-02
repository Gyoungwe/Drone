import { lazy, Suspense } from "react";
import { EditorialModal } from "../../components/ui/EditorialModal";
import { useT } from "../../i18n";

const ZoteroPanel = lazy(() =>
	import("../../components/knowledge/ZoteroPanel").then((m) => ({ default: m.ZoteroPanel })),
);
const InstitutionalAccessSection = lazy(() =>
	import("../../components/knowledge/InstitutionalAccessSection").then((m) => ({
		default: m.InstitutionalAccessSection,
	})),
);

export type PanelTarget = "zotero" | "institutional";

/** 连接器的现有配置面板（与旧页抽屉同一组件），装进弹窗卡片模板；凭据仍由各面板自己的存储管理。 */
export function ConfigPanelModal({ target, onClose }: { target: PanelTarget; onClose: () => void }) {
	const t = useT();
	return (
		<EditorialModal
			open
			size="lg"
			title={t(target === "zotero" ? "bots.connectors.zotero" : "bots.connectors.institutional")}
			subtitle={t("skillsConnections.v2.configSubtitle")}
			onClose={onClose}
			testId="v2-cap-config"
		>
			<Suspense fallback={<p className="v2-cap-note">{t("skillsConnections.v2.loading")}</p>}>
				{target === "zotero" ? <ZoteroPanel /> : <InstitutionalAccessSection />}
			</Suspense>
		</EditorialModal>
	);
}
