import type { ExtensionCredentialStatus, KnowledgeSkeletonResult, KnowledgeVaultConfig } from "@drone/shared";
import { useCallback, useEffect, useState } from "react";
import { getPi } from "../../api";
import { useT } from "../../i18n";
import { stripIpcErrorPrefix } from "../../lib/format";
import { useSessionsStore } from "../../stores/sessions";
import { pushToast } from "../../stores/toasts";
import { useUiStore } from "../../stores/ui";
import { VaultPolicyRows, type VaultProfile, type VaultReviewMode } from "../knowledge/VaultPolicyRows";
import { VaultPostBindModal } from "../knowledge/VaultPostBindModal";
import { VaultTidyReviewModal } from "../knowledge/VaultTidyReviewModal";
import { Rows, SettingRow, StatusChip } from "../settings/parts";
import { WebdavCredentialRows } from "./WebdavCredentialRows";

type Profile = VaultProfile;
type ReviewMode = VaultReviewMode;
const errMsg = (e: unknown) => stripIpcErrorPrefix(e instanceof Error ? e.message : String(e));

export interface KnowledgeVaultPanelProps {
	onSaved?: () => void;
	onClose?: () => void;
}

async function fetchInitialVaultPanel(): Promise<{
	cfg: KnowledgeVaultConfig | null;
	formal: string | null;
	cred: ExtensionCredentialStatus | null;
}> {
	const pi = getPi();
	const [cfgRes, formalRes, credRes] = await Promise.allSettled([
		pi.getKnowledgeVaultConfig(),
		typeof pi.formalKnowledgeVault === "function" ? pi.formalKnowledgeVault() : Promise.resolve(null),
		typeof pi.getExtensionCredentialStatus === "function"
			? pi.getExtensionCredentialStatus()
			: Promise.resolve(null),
	]);
	return {
		cfg: cfgRes.status === "fulfilled" ? cfgRes.value : null,
		formal: formalRes.status === "fulfilled" ? formalRes.value : null,
		cred: credRes.status === "fulfilled" ? credRes.value : null,
	};
}

async function saveVaultSettingsAndReset(
	nextEnabled: boolean,
	nextVault: string,
	profile: Profile,
	reviewMode: ReviewMode,
): Promise<void> {
	const pi = getPi();
	await pi.saveKnowledgeVaultConfig({
		vault: nextEnabled ? nextVault : null,
		enabled: nextEnabled,
		profile,
		reviewMode,
	});
	if (typeof pi.knowledgeAct === "function") await pi.knowledgeAct({ action: "resetHost" });
}

async function previewVaultSkeleton(dir: string, cwd?: string): Promise<KnowledgeSkeletonResult | null> {
	if (!dir || typeof getPi().knowledgeAct !== "function") return null;
	try {
		return (await getPi().knowledgeAct({
			action: "initSkeleton",
			input: { vaultRoot: dir, dryRun: true },
			...(cwd ? { cwd } : {}),
		})) as KnowledgeSkeletonResult;
	} catch {
		return null;
	}
}

interface PanelUiState {
	vault: string;
	enabled: boolean;
	profile: Profile;
	reviewMode: ReviewMode;
	formalVault: string | null;
	credStatus: ExtensionCredentialStatus | null;
	skeleton: KnowledgeSkeletonResult | null;
	modal: "post-bind" | "tidy" | null;
	busy: boolean;
	error: string | null;
}

const INITIAL_PANEL_STATE: PanelUiState = {
	vault: "",
	enabled: false,
	profile: "hybrid",
	reviewMode: "automatic",
	formalVault: null,
	credStatus: null,
	skeleton: null,
	modal: null,
	busy: false,
	error: null,
};

function useVaultPanelActions(
	st: PanelUiState,
	patch: (p: Partial<PanelUiState>) => void,
	cwd: string | undefined,
	previewSkeleton: (dir: string) => Promise<void>,
	onSaved?: () => void,
) {
	const t = useT();
	const run = async (work: () => Promise<void>) => {
		patch({ busy: true, error: null });
		try {
			await work();
		} catch (e) {
			patch({ error: errMsg(e) });
		} finally {
			patch({ busy: false });
		}
	};
	return {
		pickFolder: async () => {
			const picked = await getPi().pickDirectory();
			if (!picked) return;
			patch({ vault: picked, enabled: true, error: null });
			await previewSkeleton(picked);
		},
		saveConfig: (nextEnabled: boolean, nextVault: string) =>
			run(async () => {
				await saveVaultSettingsAndReset(nextEnabled, nextVault, st.profile, st.reviewMode);
				const trimmed = nextVault.trim();
				patch({
					enabled: nextEnabled,
					...(nextEnabled && trimmed ? { vault: trimmed, modal: "post-bind" } : { modal: null }),
				});
				pushToast(
					"info",
					"skillsConnections.v2.knowledge.savedToast",
					nextEnabled ? trimmed : t("skillsConnections.v2.knowledge.disabledStatus"),
				);
				onSaved?.();
			}),
		runInitSkeleton: () =>
			st.vault
				? run(async () => {
						const res = (await getPi().knowledgeAct({
							action: "initSkeleton",
							input: { vaultRoot: st.vault, dryRun: false },
							...(cwd ? { cwd } : {}),
						})) as KnowledgeSkeletonResult;
						patch({ skeleton: res });
						pushToast(
							"info",
							"skillsConnections.v2.knowledge.skeletonDoneToast",
							t("skillsConnections.v2.knowledge.skeletonStats", {
								created: res.createdCount,
								kept: res.keptCount,
							}),
						);
					})
				: Promise.resolve(),
	};
}

function useVaultPanelState(onSaved?: () => void) {
	const cwd = useSessionsStore((s) => s.cwd) || undefined;
	const [st, setSt] = useState<PanelUiState>(INITIAL_PANEL_STATE);
	const patch = useCallback((p: Partial<PanelUiState>) => setSt((prev) => ({ ...prev, ...p })), []);
	const previewSkeleton = useCallback(
		async (dir: string) => patch({ skeleton: await previewVaultSkeleton(dir, cwd) }),
		[cwd, patch],
	);

	useEffect(() => {
		void fetchInitialVaultPanel().then(({ cfg, formal, cred }) => {
			const dir = cfg?.vault ?? "";
			patch({
				...(cfg
					? {
							vault: dir,
							enabled: Boolean(cfg.enabled && dir),
							profile: cfg.profile ?? "hybrid",
							reviewMode: cfg.reviewMode ?? "automatic",
						}
					: {}),
				...(formal ? { formalVault: formal } : {}),
				...(cred ? { credStatus: cred } : {}),
			});
			if (dir) void previewSkeleton(dir);
		});
	}, [previewSkeleton, patch]);

	const actions = useVaultPanelActions(st, patch, cwd, previewSkeleton, onSaved);
	return {
		...st,
		...actions,
		setVault: (vault: string) => patch({ vault }),
		setEnabled: (enabled: boolean) => patch({ enabled }),
		setProfile: (profile: Profile) => patch({ profile }),
		setReviewMode: (reviewMode: ReviewMode) => patch({ reviewMode }),
		setCredStatus: (credStatus: ExtensionCredentialStatus) => patch({ credStatus }),
		setModal: (modal: "post-bind" | "tidy" | null) => patch({ modal }),
		setError: (error: string | null) => patch({ error }),
		previewSkeleton,
	};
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
						<button
							type="button"
							className="v2-cap-btn"
							disabled={s.busy || missingCount === 0}
							onClick={() => void s.runInitSkeleton()}
							data-testid="v2-kb-init-skeleton"
						>
							{missingCount > 0
								? t("skillsConnections.v2.knowledge.skeletonInitBtn", { count: missingCount })
								: t("skillsConnections.v2.knowledge.skeletonReady")}
						</button>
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
						<button
							type="button"
							className="v2-cap-btn"
							disabled={s.busy}
							onClick={() => void s.pickFolder()}
							data-testid="v2-kb-pick-dir"
						>
							{t("skillsConnections.v2.knowledge.pickDir")}
						</button>
						{s.formalVault && s.formalVault !== s.vault && (
							<button
								type="button"
								className="v2-cap-btn"
								disabled={s.busy}
								onClick={() => {
									s.setVault(s.formalVault ?? "");
									s.setEnabled(true);
									if (s.formalVault) void s.previewSkeleton(s.formalVault);
								}}
								data-testid="v2-kb-use-formal"
							>
								{t("skillsConnections.v2.knowledge.useFormal")}
							</button>
						)}
						{s.enabled && (
							<button
								type="button"
								className="v2-cap-btn"
								disabled={s.busy}
								onClick={() => void s.saveConfig(false, "")}
								data-testid="v2-kb-disable"
							>
								{t("skillsConnections.v2.knowledge.pauseBtn")}
							</button>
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
				<button
					type="button"
					className="v2-cap-btn is-primary"
					disabled={s.busy || (s.enabled && !s.vault)}
					onClick={() => void s.saveConfig(Boolean(s.vault), s.vault)}
					data-testid="v2-kb-save-config"
				>
					{t("skillsConnections.v2.knowledge.saveBtn")}
				</button>
				<button
					type="button"
					className="v2-cap-btn"
					onClick={() => {
						useUiStore.getState().setView("memory");
						onClose?.();
					}}
					data-testid="v2-kb-goto-knowledge"
				>
					{t("skillsConnections.v2.knowledge.gotoKnowledge")}
				</button>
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
