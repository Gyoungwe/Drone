import { EditorialModal } from "../../components/ui/EditorialModal";
import { useT } from "../../i18n";
import { InstitutionalPanel } from "./InstitutionalPanel";
import { KnowledgeVaultPanel } from "./KnowledgeVaultPanel";
import { ZoteroCredentialPanel } from "./ZoteroCredentialPanel";

export type PanelTarget = "zotero" | "institutional" | "knowledge";

const TITLE_KEY = {
	zotero: "bots.connectors.zotero",
	institutional: "bots.connectors.institutional",
	knowledge: "skillsConnections.v2.knowledge.modalTitle",
} as const;

/** 连接器配置：Zotero / 知识库 WebDAV 存系统钥匙串，知识库 Vault 写 Pi settings.json，机构访问用宿主配置。 */
export function ConfigPanelModal({
	target,
	onClose,
	onChanged,
}: {
	target: PanelTarget;
	onClose: () => void;
	onChanged?: () => void;
}) {
	const t = useT();
	return (
		<EditorialModal
			open
			size="lg"
			title={t(TITLE_KEY[target])}
			subtitle={t("skillsConnections.v2.configSubtitle")}
			onClose={onClose}
			testId="v2-cap-config"
		>
			{target === "zotero" ? (
				<ZoteroCredentialPanel />
			) : target === "knowledge" ? (
				<KnowledgeVaultPanel onSaved={onChanged} onClose={onClose} />
			) : (
				<InstitutionalPanel />
			)}
		</EditorialModal>
	);
}
