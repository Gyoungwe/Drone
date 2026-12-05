import type { HostEnvironment, ProviderInfo } from "@drone/shared";
import { type RefObject, useEffect, useState } from "react";
import { getPi } from "../../api";
import { useT } from "../../i18n";
import { useProjectsStore } from "../../stores/projects";
import {
	countRemoteSshHosts,
	hasOnboardingHostApi,
	isValidContactEmail,
	type KnowledgeMode,
	type ProviderProbeState,
	pickFallbackSearchModel,
	type WorkspaceMode,
} from "./onboarding-model";

interface LoadedData {
	providers: ProviderInfo[];
	workspaceMode: WorkspaceMode;
	workspacePath: string | null;
	hostEnv: HostEnvironment | null;
	remoteHostCount: number;
	vaultPath: string | null;
	knowledgeMode: KnowledgeMode;
	formalVault: string | null;
	contactEmail: string;
	suggestedEmail: string | null;
}

async function fetchOnboardingData(): Promise<LoadedData> {
	const pi = getPi();
	const [providers, vaultConfig, formalVault, hostEnv, hosts, sshConfigs, rosterProjects] = await Promise.all(
		[
			pi.listProviders(),
			pi.getKnowledgeVaultConfig(),
			typeof pi.formalKnowledgeVault === "function"
				? pi.formalKnowledgeVault().catch(() => null)
				: Promise.resolve(null),
			typeof pi.hostEnvironment === "function"
				? pi.hostEnvironment().catch(() => null)
				: Promise.resolve(null),
			typeof pi.listHosts === "function" ? pi.listHosts().catch(() => []) : Promise.resolve([]),
			typeof pi.listSshConfig === "function" ? pi.listSshConfig().catch(() => []) : Promise.resolve([]),
			typeof pi.listProjects === "function"
				? pi
						.listProjects()
						.then((r) => r.projects)
						.catch(() => [] as string[])
				: Promise.resolve([] as string[]),
		],
	);
	const existingProject = rosterProjects[0] ?? useProjectsStore.getState().addedProjects[0] ?? null;
	const knowledgeMode: KnowledgeMode = vaultConfig.enabled && vaultConfig.vault ? "enable" : "disable";
	return {
		providers,
		workspaceMode: existingProject ? "project" : "daily",
		workspacePath: existingProject,
		hostEnv,
		remoteHostCount: countRemoteSshHosts(hosts, sshConfigs.length),
		vaultPath: vaultConfig.vault,
		knowledgeMode,
		formalVault,
		contactEmail: vaultConfig.contactEmail ?? "",
		suggestedEmail: vaultConfig.suggestedEmail ?? null,
	};
}

export function useOnboardingDialogSync(open: boolean, dialogRef: RefObject<HTMLDialogElement | null>) {
	useEffect(() => {
		const el = dialogRef.current;
		if (!el) return;
		if (open) {
			if (!el.open) el.showModal();
			el.focus();
		} else if (el.open) {
			el.close();
		}
	}, [open, dialogRef]);
}

export function useOnboardingLoader(open: boolean) {
	const t = useT();
	const [loading, setLoading] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [providers, setProviders] = useState<ProviderInfo[]>([]);
	const [workspaceMode, setWorkspaceMode] = useState<WorkspaceMode>("daily");
	const [workspacePath, setWorkspacePath] = useState<string | null>(null);
	const [hostEnv, setHostEnv] = useState<HostEnvironment | null>(null);
	const [remoteHostCount, setRemoteHostCount] = useState(0);
	const [knowledgeMode, setKnowledgeMode] = useState<KnowledgeMode>("disable");
	const [vaultPath, setVaultPath] = useState<string | null>(null);
	const [formalVault, setFormalVault] = useState<string | null>(null);
	const [contactEmail, setContactEmail] = useState("");
	const [suggestedEmail, setSuggestedEmail] = useState<string | null>(null);

	useEffect(() => {
		if (!open || !hasOnboardingHostApi()) return;
		let cancelled = false;
		setError(null);
		setLoading(true);
		void fetchOnboardingData()
			.then((data) => {
				if (cancelled) return;
				setProviders(data.providers);
				setWorkspaceMode(data.workspaceMode);
				setWorkspacePath(data.workspacePath);
				setHostEnv(data.hostEnv);
				setRemoteHostCount(data.remoteHostCount);
				setVaultPath(data.vaultPath);
				setKnowledgeMode(data.knowledgeMode);
				setFormalVault(data.formalVault);
				setContactEmail(data.contactEmail);
				setSuggestedEmail(data.suggestedEmail);
				setLoading(false);
			})
			.catch((err: unknown) => {
				if (cancelled) return;
				setLoading(false);
				setError(
					t("firstRun.wizard.loadFailed", { error: err instanceof Error ? err.message : String(err) }),
				);
			});
		return () => {
			cancelled = true;
		};
	}, [open, t]);

	return {
		loading,
		error,
		setError,
		providers,
		workspaceMode,
		setWorkspaceMode,
		workspacePath,
		setWorkspacePath,
		hostEnv,
		remoteHostCount,
		knowledgeMode,
		setKnowledgeMode,
		vaultPath,
		setVaultPath,
		formalVault,
		contactEmail,
		setContactEmail,
		suggestedEmail,
	};
}

interface OnboardingApplyInput {
	providers: readonly ProviderInfo[];
	workspaceMode: WorkspaceMode;
	workspacePath: string | null;
	knowledgeMode: KnowledgeMode;
	vaultPath: string | null;
	contactEmail: string;
}

async function applyOnboardingChanges(input: OnboardingApplyInput): Promise<string | null> {
	const pi = getPi();
	const fallbackModel = pickFallbackSearchModel(input.providers);
	if (fallbackModel && typeof pi.getSearchModel === "function" && typeof pi.setSearchModel === "function") {
		const currentSearch = await pi.getSearchModel().catch(() => null);
		if (!currentSearch) {
			await pi.setSearchModel(fallbackModel).catch(() => undefined);
		}
	}
	let addedProjectRoot: string | null = null;
	if (input.workspaceMode === "project" && input.workspacePath && typeof pi.addProject === "function") {
		const { root } = await pi.addProject(input.workspacePath);
		addedProjectRoot = root;
		await useProjectsStore.getState().load();
		useProjectsStore.getState().select(root);
	}
	const trimmedEmail = input.contactEmail.trim();
	await pi.saveKnowledgeVaultConfig({
		vault: input.knowledgeMode === "enable" ? input.vaultPath : null,
		enabled: input.knowledgeMode === "enable",
		contactEmail: trimmedEmail || null,
	});
	return addedProjectRoot;
}

function validateOnboardingFinish(
	state: ReturnType<typeof useOnboardingLoader>,
	t: ReturnType<typeof useT>,
): string | null {
	if (state.workspaceMode === "project" && !state.workspacePath) {
		return t("firstRun.wizard.step2.pathRequired");
	}
	if (state.knowledgeMode === "enable" && !state.vaultPath) {
		return t("firstRun.wizard.step3.pathRequired");
	}
	const trimmedEmail = state.contactEmail.trim();
	if (trimmedEmail && !isValidContactEmail(trimmedEmail)) {
		return t("firstRun.wizard.step3.emailInvalid");
	}
	return null;
}

function pickDirInto(
	onPicked: (picked: string) => void,
	setError: (msg: string | null) => void,
	t: ReturnType<typeof useT>,
) {
	setError(null);
	void getPi()
		.pickDirectory()
		.then((picked) => {
			if (picked) onPicked(picked);
		})
		.catch((err: unknown) =>
			setError(t("firstRun.wizard.saveFailed", { error: err instanceof Error ? err.message : String(err) })),
		);
}

export function useOnboardingActions(
	open: boolean,
	state: ReturnType<typeof useOnboardingLoader>,
	completeOnboarding: () => void,
) {
	const t = useT();
	const [saving, setSaving] = useState(false);
	const [probes, setProbes] = useState<Record<string, ProviderProbeState>>({});

	useEffect(() => {
		if (open) setProbes({});
	}, [open]);

	const runTest = (providerId: string) => {
		setProbes((prev) => ({ ...prev, [providerId]: "testing" }));
		void getPi()
			.testProvider(providerId)
			.then((res) => setProbes((prev) => ({ ...prev, [providerId]: res })))
			.catch((err: unknown) =>
				setProbes((prev) => ({
					...prev,
					[providerId]: { ok: false, error: err instanceof Error ? err.message : String(err) },
				})),
			);
	};

	const pickWorkspace = () =>
		pickDirInto(
			(picked) => {
				state.setWorkspacePath(picked);
				state.setWorkspaceMode("project");
			},
			state.setError,
			t,
		);

	const pickVault = () =>
		pickDirInto(
			(picked) => {
				state.setVaultPath(picked);
				state.setKnowledgeMode("enable");
			},
			state.setError,
			t,
		);

	const handleFinish = async () => {
		const validationError = validateOnboardingFinish(state, t);
		if (validationError) {
			state.setError(validationError);
			return;
		}
		setSaving(true);
		state.setError(null);
		try {
			const addedRoot = await applyOnboardingChanges({
				providers: state.providers,
				workspaceMode: state.workspaceMode,
				workspacePath: state.workspacePath,
				knowledgeMode: state.knowledgeMode,
				vaultPath: state.vaultPath,
				contactEmail: state.contactEmail.trim(),
			});
			completeOnboarding();
			if (addedRoot && typeof getPi().ensureProjectTrust === "function") {
				void getPi()
					.ensureProjectTrust(addedRoot)
					.catch(() => undefined);
			}
		} catch (err: unknown) {
			state.setError(
				t("firstRun.wizard.saveFailed", { error: err instanceof Error ? err.message : String(err) }),
			);
		} finally {
			setSaving(false);
		}
	};

	return { saving, probes, runTest, pickWorkspace, pickVault, handleFinish };
}
