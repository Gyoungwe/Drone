import type { KnowledgeVaultConfig } from "@drone/shared";
import { useT } from "../../i18n";
import { Segmented, SettingRow } from "../settings/parts";

export type VaultProfile = NonNullable<KnowledgeVaultConfig["profile"]>;
export type VaultReviewMode = NonNullable<KnowledgeVaultConfig["reviewMode"]>;

/** 共用知识库策略行：研究库形态（hybrid / project / literature）+ Wiki 审核策略（automatic / strict）。 */
export function VaultPolicyRows({
	profile,
	reviewMode,
	onProfile,
	onReviewMode,
}: {
	profile: VaultProfile;
	reviewMode: VaultReviewMode;
	onProfile: (next: VaultProfile) => void;
	onReviewMode: (next: VaultReviewMode) => void;
}) {
	const t = useT();
	return (
		<>
			<SettingRow
				title={t("skillsConnections.v2.knowledge.profileLabel")}
				control={
					<Segmented
						value={profile}
						label={t("skillsConnections.v2.knowledge.profileLabel")}
						options={[
							{ value: "hybrid", label: t("skillsConnections.v2.knowledge.profile.hybrid") },
							{ value: "project", label: t("skillsConnections.v2.knowledge.profile.project") },
							{ value: "literature", label: t("skillsConnections.v2.knowledge.profile.literature") },
						]}
						onChange={onProfile}
					/>
				}
			/>
			<SettingRow
				title={t("skillsConnections.v2.knowledge.reviewModeLabel")}
				control={
					<Segmented
						value={reviewMode}
						label={t("skillsConnections.v2.knowledge.reviewModeLabel")}
						options={[
							{ value: "automatic", label: t("skillsConnections.v2.knowledge.reviewMode.automatic") },
							{ value: "strict", label: t("skillsConnections.v2.knowledge.reviewMode.strict") },
						]}
						onChange={onReviewMode}
					/>
				}
			/>
		</>
	);
}
