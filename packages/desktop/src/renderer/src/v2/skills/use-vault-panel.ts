import type { ExtensionCredentialStatus, KnowledgeSkeletonResult } from "@drone/shared";
import { useCallback, useEffect, useState } from "react";
import { getPi } from "../../api";
import { useT } from "../../i18n";
import { stripIpcErrorPrefix } from "../../lib/format";
import { useSessionsStore } from "../../stores/sessions";
import { pushToast } from "../../stores/toasts";
import type { VaultProfile, VaultReviewMode } from "../knowledge/VaultPolicyRows";
import {
	fetchVaultBindContext,
	fetchVaultSkeletonPreview,
	saveVaultConfigAndReset,
} from "../knowledge/vault-bind-client";

const errMsg = (e: unknown) => stripIpcErrorPrefix(e instanceof Error ? e.message : String(e));

export interface VaultPanelUiState {
	vault: string;
	enabled: boolean;
	profile: VaultProfile;
	reviewMode: VaultReviewMode;
	formalVault: string | null;
	credStatus: ExtensionCredentialStatus | null;
	skeleton: KnowledgeSkeletonResult | null;
	modal: "post-bind" | "tidy" | null;
	busy: boolean;
	error: string | null;
}

const INITIAL_PANEL_STATE: VaultPanelUiState = {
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
	st: VaultPanelUiState,
	patch: (p: Partial<VaultPanelUiState>) => void,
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
				await saveVaultConfigAndReset({
					vault: nextEnabled ? nextVault : null,
					enabled: nextEnabled,
					profile: st.profile,
					reviewMode: st.reviewMode,
				});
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

export function useVaultPanelState(onSaved?: () => void) {
	const cwd = useSessionsStore((s) => s.cwd) || undefined;
	const [st, setSt] = useState<VaultPanelUiState>(INITIAL_PANEL_STATE);
	const patch = useCallback((p: Partial<VaultPanelUiState>) => setSt((prev) => ({ ...prev, ...p })), []);
	const previewSkeleton = useCallback(
		async (dir: string) => patch({ skeleton: await fetchVaultSkeletonPreview(dir, cwd, true) }),
		[cwd, patch],
	);

	useEffect(() => {
		void fetchVaultBindContext(true).then(({ cfg, formal, cred }) => {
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
		setProfile: (profile: VaultProfile) => patch({ profile }),
		setReviewMode: (reviewMode: VaultReviewMode) => patch({ reviewMode }),
		setCredStatus: (credStatus: ExtensionCredentialStatus) => patch({ credStatus }),
		setModal: (modal: "post-bind" | "tidy" | null) => patch({ modal }),
		setError: (error: string | null) => patch({ error }),
		previewSkeleton,
	};
}
