import { EditorialModal } from "../../components/ui/EditorialModal";
import { useT } from "../../i18n";
import { InstitutionalPanel } from "./InstitutionalPanel";
import { ZoteroCredentialPanel } from "./ZoteroCredentialPanel";

export type PanelTarget = "zotero" | "institutional";

/** 连接器配置：Zotero 登录存系统钥匙串（宿主应答 pi-research:credential），机构访问用宿主自己的配置。 */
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
			{target === "zotero" ? <ZoteroCredentialPanel /> : <InstitutionalPanel />}
		</EditorialModal>
	);
}
