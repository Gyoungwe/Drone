import { useT } from "../../i18n";
import { useUiStore } from "../../stores/ui";
import { VaultPolicyRows } from "../knowledge/VaultPolicyRows";
import { VaultPostBindModal } from "../knowledge/VaultPostBindModal";
import { VaultTidyReviewModal } from "../knowledge/VaultTidyReviewModal";
import { V2Button } from "../primitives";
import { Rows, SettingRow, StatusChip } from "../settings/parts";
import { useVaultPanelState } from "./use-vault-panel";
import { WebdavCredentialRows } from "./WebdavCredentialRows";

export interface KnowledgeVaultPanelProps {
	onSaved?: () => void;
	onClose?: () => void;
}

function VaultModeRows({ s }: { s: ReturnType<typeof useVaultPanelState> }) {
	const t = useT();
	const missingCount = s.skeleton?.items.filter((i) => i.status === "will-create").length ?? 0;
	return (
		<>
			<VaultPolicyRows
				profile={s.profile}
				reviewMode={s.reviewMode}
				onProfile={s.setProfile}
				onReviewMode={s.setReviewMode}
			/>
			{s.vault && (
				<SettingRow
					title={t("skillsConnections.v2.knowledge.skeletonLabel")}
					hint={
						s.skeleton
							? t("skillsConnections.v2.knowledge.skeletonSummary", {
									missing: missingCount,
									existing: s.skeleton.items.length - missingCount,
								})
							: t("skillsConnections.v2.knowledge.skeletonHint")
					}
					control={
						<V2Button
							size="sm"
							disabled={s.busy || missingCount === 0}
							onClick={() => void s.runInitSkeleton()}
							data-testid="v2-kb-init-skeleton"
						>
							{missingCount > 0
								? t("skillsConnections.v2.knowledge.skeletonInitBtn", { count: missingCount })
								: t("skillsConnections.v2.knowledge.skeletonReady")}
						</V2Button>
					}
				/>
			)}
		</>
	);
}

function VaultDirRows({ s }: { s: ReturnType<typeof useVaultPanelState> }) {
	const t = useT();
	return (
		<>
			<SettingRow
				title={t("skillsConnections.v2.knowledge.statusLabel")}
				hint={s.enabled && s.vault ? s.vault : t("skillsConnections.v2.knowledge.unboundHint")}
				control={
					<StatusChip tone={s.enabled && s.vault ? "ok" : "idle"}>
						{t(
							s.enabled && s.vault
								? "skillsConnections.v2.knowledge.boundStatus"
								: "skillsConnections.v2.knowledge.unboundStatus",
						)}
					</StatusChip>
				}
			/>
			<SettingRow
				title={t("skillsConnections.v2.knowledge.vaultDirLabel")}
				hint={t("skillsConnections.v2.knowledge.vaultDirHint")}
				control={
					<div className="v2-kn-row">
						<V2Button
							size="sm"
							disabled={s.busy}
							onClick={() => void s.pickFolder()}
							data-testid="v2-kb-pick-dir"
						>
							{t("skillsConnections.v2.knowledge.pickDir")}
						</V2Button>
						{s.formalVault && s.formalVault !== s.vault && (
							<V2Button
								size="sm"
								disabled={s.busy}
								onClick={() => {
									s.setVault(s.formalVault ?? "");
									s.setEnabled(true);
									if (s.formalVault) void s.previewSkeleton(s.formalVault);
								}}
								data-testid="v2-kb-use-formal"
							>
								{t("skillsConnections.v2.knowledge.useFormal")}
							</V2Button>
						)}
						{s.enabled && (
							<V2Button
								size="sm"
								disabled={s.busy}
								onClick={() => void s.saveConfig(false, "")}
								data-testid="v2-kb-disable"
							>
								{t("skillsConnections.v2.knowledge.pauseBtn")}
							</V2Button>
						)}
					</div>
				}
			/>
		</>
	);
}

/** 知识库连接器配置面板：绑定/切换 Vault、研究库形态与审核策略、导航骨架补齐与 WebDAV 凭据。 */
export function KnowledgeVaultPanel({ onSaved, onClose }: KnowledgeVaultPanelProps) {
	const t = useT();
	const s = useVaultPanelState(onSaved);
	return (
		<div className="v2-cred-panel" data-testid="v2-knowledge-vault-panel">
			<Rows>
				<VaultDirRows s={s} />
				<VaultModeRows s={s} />
				<WebdavCredentialRows
					status={s.credStatus}
					busy={s.busy}
					onStatus={s.setCredStatus}
					onError={s.setError}
				/>
			</Rows>
			{s.error && (
				<p role="alert" className="v2-cap-note">
					{s.error}
				</p>
			)}
			<div className="v2-cred-actions">
				<V2Button
					size="sm"
					variant="primary"
					disabled={s.busy || (s.enabled && !s.vault)}
					onClick={() => void s.saveConfig(Boolean(s.vault), s.vault)}
					data-testid="v2-kb-save-config"
				>
					{t("skillsConnections.v2.knowledge.saveBtn")}
				</V2Button>
				<V2Button
					size="sm"
					onClick={() => {
						useUiStore.getState().setView("memory");
						onClose?.();
					}}
					data-testid="v2-kb-goto-knowledge"
				>
					{t("skillsConnections.v2.knowledge.gotoKnowledge")}
				</V2Button>
			</div>
			{s.modal === "post-bind" && s.vault && (
				<VaultPostBindModal
					vaultPath={s.vault}
					onClose={() => s.setModal(null)}
					onMutated={() => void s.previewSkeleton(s.vault)}
					onEnterTidy={() => s.setModal("tidy")}
				/>
			)}
			{s.modal === "tidy" && (
				<VaultTidyReviewModal
					onClose={() => s.setModal(null)}
					onMutated={() => void s.previewSkeleton(s.vault)}
					onOpenBind={() => s.setModal(null)}
					autoScan
				/>
			)}
		</div>
	);
}
