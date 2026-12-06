import type { KnowledgeSkeletonResult, KnowledgeVaultConfig } from "@drone/shared";
import { useCallback, useEffect, useState } from "react";
import { getPi } from "../../api";
import { EditorialModal } from "../../components/ui/EditorialModal";
import { useT } from "../../i18n";
import { stripIpcErrorPrefix } from "../../lib/format";
import { useSessionsStore } from "../../stores/sessions";
import { pushToast } from "../../stores/toasts";
import { Rows, SettingRow, StatusChip } from "../settings/parts";
import { VaultPolicyRows, type VaultProfile, type VaultReviewMode } from "./VaultPolicyRows";

type Profile = VaultProfile;
type ReviewMode = VaultReviewMode;
const errMsg = (e: unknown) => stripIpcErrorPrefix(e instanceof Error ? e.message : String(e));

export interface VaultBindModalProps {
	onClose: () => void;
	onBound: (vaultPath: string) => void;
}

async function saveVaultBinding(
	vault: string,
	profile: Profile,
	reviewMode: ReviewMode,
	initMissing: boolean,
	skeleton: KnowledgeSkeletonResult | null,
	cwd?: string,
): Promise<void> {
	const pi = getPi();
	await pi.saveKnowledgeVaultConfig({ vault, enabled: true, profile, reviewMode });
	if (typeof pi.knowledgeAct !== "function") return;
	await pi.knowledgeAct({ action: "resetHost" });
	if (initMissing && skeleton && skeleton.createdCount > 0) {
		await pi.knowledgeAct({
			action: "initSkeleton",
			input: { vaultRoot: vault, dryRun: false },
			...(cwd ? { cwd } : {}),
		});
	}
}

function useVaultBindInit(onConfig: (cfg: KnowledgeVaultConfig) => void, onFormal: (dir: string) => void) {
	useEffect(() => {
		let live = true;
		const pi = getPi();
		void Promise.allSettled([
			pi.getKnowledgeVaultConfig(),
			typeof pi.formalKnowledgeVault === "function" ? pi.formalKnowledgeVault() : Promise.resolve(null),
		]).then(([cfgRes, formalRes]) => {
			if (!live) return;
			if (cfgRes.status === "fulfilled" && cfgRes.value) onConfig(cfgRes.value);
			if (formalRes.status === "fulfilled" && formalRes.value) onFormal(formalRes.value);
		});
		return () => {
			live = false;
		};
	}, [onConfig, onFormal]);
}

async function fetchSkeletonPreview(dir: string, cwd?: string): Promise<KnowledgeSkeletonResult | null> {
	if (!dir || typeof getPi().knowledgeAct !== "function") return null;
	return (await getPi().knowledgeAct({
		action: "initSkeleton",
		input: { vaultRoot: dir, dryRun: true },
		...(cwd ? { cwd } : {}),
	})) as KnowledgeSkeletonResult;
}

interface BindUiState {
	vault: string;
	formalVault: string | null;
	profile: Profile;
	reviewMode: ReviewMode;
	initMissing: boolean;
	skeleton: KnowledgeSkeletonResult | null;
	expandedPath: string | null;
	busy: boolean;
	error: string | null;
}

const INITIAL_BIND_STATE: BindUiState = {
	vault: "",
	formalVault: null,
	profile: "hybrid",
	reviewMode: "automatic",
	initMissing: false,
	skeleton: null,
	expandedPath: null,
	busy: false,
	error: null,
};

function useVaultBindState(onBound: (vaultPath: string) => void) {
	const cwd = useSessionsStore((s) => s.cwd) || undefined;
	const [st, setSt] = useState<BindUiState>(INITIAL_BIND_STATE);
	const patch = useCallback((p: Partial<BindUiState>) => setSt((prev) => ({ ...prev, ...p })), []);

	const loadPreview = useCallback(
		async (dir: string) => {
			try {
				const res = await fetchSkeletonPreview(dir, cwd);
				const first = (res?.items.find((i) => i.status === "will-create") ?? res?.items[0])?.path ?? null;
				patch({ skeleton: res, expandedPath: first });
			} catch (e) {
				patch({ skeleton: null, error: errMsg(e) });
			}
		},
		[cwd, patch],
	);

	const onConfig = useCallback(
		(cfg: KnowledgeVaultConfig) => {
			const dir = cfg.vault ?? "";
			patch({ vault: dir, profile: cfg.profile ?? "hybrid", reviewMode: cfg.reviewMode ?? "automatic" });
			if (dir) void loadPreview(dir);
		},
		[loadPreview, patch],
	);
	const onFormal = useCallback((formalVault: string) => patch({ formalVault }), [patch]);
	useVaultBindInit(onConfig, onFormal);

	const pickDir = async () => {
		const picked = await getPi().pickDirectory();
		if (!picked) return;
		patch({ vault: picked, error: null });
		await loadPreview(picked);
	};

	const submit = async () => {
		if (!st.vault.trim()) return;
		patch({ busy: true, error: null });
		try {
			const trimmed = st.vault.trim();
			await saveVaultBinding(trimmed, st.profile, st.reviewMode, st.initMissing, st.skeleton, cwd);
			pushToast("info", "memoryPage.v2.vaultUi.boundToast", trimmed);
			onBound(trimmed);
		} catch (e) {
			patch({ error: errMsg(e) });
		} finally {
			patch({ busy: false });
		}
	};

	return {
		...st,
		setVault: (vault: string) => patch({ vault }),
		setProfile: (profile: Profile) => patch({ profile }),
		setReviewMode: (reviewMode: ReviewMode) => patch({ reviewMode }),
		setInitMissing: (initMissing: boolean) => patch({ initMissing }),
		setExpandedPath: (expandedPath: string | null) => patch({ expandedPath }),
		setError: (error: string | null) => patch({ error }),
		loadPreview,
		pickDir,
		submit,
	};
}

function SkeletonPreviewBox({
	skeleton,
	initMissing,
	onToggleInit,
	expandedPath,
	onTogglePath,
}: {
	skeleton: KnowledgeSkeletonResult;
	initMissing: boolean;
	onToggleInit: (next: boolean) => void;
	expandedPath: string | null;
	onTogglePath: (path: string | null) => void;
}) {
	const t = useT();
	const missingCount = skeleton.items.filter((i) => i.status === "will-create").length;
	return (
		<div className="v2-kn-skel-box" data-testid="v2-kn-skeleton-preview">
			<div className="v2-kn-skel-head">
				<label className="v2-kn-check-label">
					<input type="checkbox" checked={initMissing} onChange={(e) => onToggleInit(e.target.checked)} />
					<span>{t("memoryPage.v2.vaultUi.skeletonCheck", { count: missingCount })}</span>
				</label>
				<span className="v2-kn-skel-note">{t("memoryPage.v2.vaultUi.skeletonSafeNote")}</span>
			</div>
			<ul className="v2-kn-skel-list">
				{skeleton.items.map((item) => {
					const expanded = expandedPath === item.path;
					const isNew = item.status === "will-create" || item.status === "created";
					return (
						<li key={item.path} className="v2-kn-skel-item">
							<button
								type="button"
								className="v2-kn-skel-row"
								aria-expanded={expanded}
								onClick={() => onTogglePath(expanded ? null : item.path)}
							>
								<span className="v2-kn-mono">{item.path}</span>
								<StatusChip tone={isNew ? "ok" : "idle"}>
									{t(isNew ? "memoryPage.v2.vaultUi.skelNew" : "memoryPage.v2.vaultUi.skelKeep")}
								</StatusChip>
							</button>
							{expanded && <pre className="v2-kn-skel-pre">{item.previewContent}</pre>}
						</li>
					);
				})}
			</ul>
		</div>
	);
}

function VaultBindRows({ s }: { s: ReturnType<typeof useVaultBindState> }) {
	const t = useT();
	return (
		<Rows>
			<SettingRow
				title={t("memoryPage.v2.vaultUi.dirLabel")}
				hint={s.vault || t("memoryPage.v2.vaultUi.dirEmptyHint")}
				control={
					<div className="v2-kn-row">
						<button
							type="button"
							className="v2-cap-btn"
							disabled={s.busy}
							onClick={() => void s.pickDir()}
							data-testid="v2-kn-bind-pick"
						>
							{t("memoryPage.v2.vaultUi.pickDirBtn")}
						</button>
						{s.formalVault && s.formalVault !== s.vault && (
							<button
								type="button"
								className="v2-cap-btn"
								disabled={s.busy}
								onClick={() => {
									s.setVault(s.formalVault ?? "");
									s.setError(null);
									if (s.formalVault) void s.loadPreview(s.formalVault);
								}}
							>
								{t("memoryPage.v2.vaultUi.useFormalBtn")}
							</button>
						)}
					</div>
				}
			/>
			<VaultPolicyRows
				profile={s.profile}
				reviewMode={s.reviewMode}
				onProfile={s.setProfile}
				onReviewMode={s.setReviewMode}
			/>
		</Rows>
	);
}

/** 绑定/切换本地知识库目录 + Create-Only 导航骨架实时预览弹窗。 */
export function VaultBindModal({ onClose, onBound }: VaultBindModalProps) {
	const t = useT();
	const s = useVaultBindState(onBound);
	return (
		<EditorialModal
			open
			size="lg"
			title={t("memoryPage.v2.vaultUi.bindModalTitle")}
			subtitle={t("memoryPage.v2.vaultUi.bindModalSub")}
			onClose={onClose}
			testId="v2-kn-bind-modal"
		>
			<div className="v2-kn-bind-body">
				<VaultBindRows s={s} />
				{s.skeleton && (
					<SkeletonPreviewBox
						skeleton={s.skeleton}
						initMissing={s.initMissing}
						onToggleInit={s.setInitMissing}
						expandedPath={s.expandedPath}
						onTogglePath={s.setExpandedPath}
					/>
				)}
				{s.error && (
					<p role="alert" className="v2-cap-note">
						{s.error}
					</p>
				)}
				<div className="v2-kn-modal-foot">
					<button type="button" className="v2-cap-btn" onClick={onClose}>
						{t("common.cancel")}
					</button>
					<button
						type="button"
						className="v2-cap-btn is-primary"
						disabled={s.busy || !s.vault.trim()}
						onClick={() => void s.submit()}
						data-testid="v2-kn-bind-submit"
					>
						{s.busy ? t("memoryPage.v2.vaultUi.bindingBtn") : t("memoryPage.v2.vaultUi.bindSubmitBtn")}
					</button>
				</div>
			</div>
		</EditorialModal>
	);
}
