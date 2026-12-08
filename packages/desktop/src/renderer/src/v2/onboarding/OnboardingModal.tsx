import { useEffect, useState, useSyncExternalStore } from "react";
import { EditorialModal } from "../../components/ui/EditorialModal";
import { useT } from "../../i18n";
import { isSplashActive, subscribeSplashActive } from "../../splash";
import { useSettingsStore } from "../../stores/settings";
import { V2Button } from "../primitives";
import { KnowledgeStep, ProvidersStep, WorkspaceEnvStep } from "./OnboardingSteps";
import { useOnboardingActions, useOnboardingLoader } from "./onboarding-hooks";
import {
	type OnboardingStep,
	type ProviderProbeState,
	shouldAutoOpenOnboarding,
	useOnboardingStore,
} from "./onboarding-model";
import "./onboarding.css";

function stepTitleKey(step: OnboardingStep) {
	if (step === 1) return "firstRun.wizard.step1.title" as const;
	if (step === 2) return "firstRun.wizard.step2.title" as const;
	return "firstRun.wizard.step3.title" as const;
}

function OnboardingStepsBar({ step }: { step: OnboardingStep }) {
	return (
		<div className="v2-ob-steps" aria-hidden="true">
			{([1, 2, 3] as const).map((idx) => (
				<span key={idx} className={`v2-ob-step-bar${idx <= step ? " is-active" : ""}`} />
			))}
		</div>
	);
}

function OnboardingFooter({
	step,
	probing,
	saving,
	onSkip,
	onPrev,
	onNext,
	onFinish,
}: {
	step: OnboardingStep;
	probing: boolean;
	saving: boolean;
	onSkip: () => void;
	onPrev: () => void;
	onNext: () => void;
	onFinish: () => void;
}) {
	const t = useT();
	return (
		<>
			{probing && step < 3 && (
				<span className="v2-ob-probe-msg" role="status" data-testid="v2-ob-probing-hint">
					{t("firstRun.wizard.probingHint")}
				</span>
			)}
			<V2Button size="sm" variant="ghost" onClick={onSkip}>
				{t("firstRun.wizard.skip")}
			</V2Button>
			{step > 1 && (
				<V2Button size="sm" variant="secondary" onClick={onPrev}>
					{t("firstRun.wizard.prev")}
				</V2Button>
			)}
			{step < 3 ? (
				<V2Button size="sm" variant="primary" disabled={probing} onClick={onNext}>
					{t("firstRun.wizard.next")}
				</V2Button>
			) : (
				<V2Button size="sm" variant="primary" disabled={saving} onClick={onFinish}>
					{saving ? t("firstRun.wizard.saving") : t("firstRun.wizard.finish")}
				</V2Button>
			)}
		</>
	);
}

function OnboardingBody({
	step,
	state,
	probes,
	onTest,
	onOpenSettings,
	onPickWorkspace,
	onPickVault,
}: {
	step: OnboardingStep;
	state: ReturnType<typeof useOnboardingLoader>;
	probes: Record<string, ProviderProbeState>;
	onTest: (providerId: string) => void;
	onOpenSettings: () => void;
	onPickWorkspace: () => void;
	onPickVault: () => void;
}) {
	const t = useT();
	return (
		<div className="v2-ob-body">
			{state.loading ? (
				<p className="v2-ob-subtitle">{t("firstRun.wizard.loading")}</p>
			) : step === 1 ? (
				<ProvidersStep
					providers={state.providers}
					probes={probes}
					onTest={onTest}
					onOpenSettings={onOpenSettings}
				/>
			) : step === 2 ? (
				<WorkspaceEnvStep
					mode={state.workspaceMode}
					workspacePath={state.workspacePath}
					hostEnv={state.hostEnv}
					remoteHostCount={state.remoteHostCount}
					onModeChange={(next) => {
						state.setError(null);
						state.setWorkspaceMode(next);
					}}
					onPickWorkspace={onPickWorkspace}
				/>
			) : (
				<KnowledgeStep
					mode={state.knowledgeMode}
					vaultPath={state.vaultPath}
					formalVault={state.formalVault}
					contactEmail={state.contactEmail}
					suggestedEmail={state.suggestedEmail}
					onModeChange={(next) => {
						state.setError(null);
						state.setKnowledgeMode(next);
					}}
					onPickFolder={onPickVault}
					onUseFormalVault={(path) => {
						state.setError(null);
						state.setVaultPath(path);
						state.setKnowledgeMode("enable");
					}}
					onContactEmailChange={(next) => {
						state.setError(null);
						state.setContactEmail(next);
					}}
				/>
			)}
			{state.error && (
				<p className="v2-ob-error" role="alert">
					{state.error}
				</p>
			)}
		</div>
	);
}

export function OnboardingModal() {
	const t = useT();
	const open = useOnboardingStore((s) => s.open);
	const openModal = useOnboardingStore((s) => s.openModal);
	const closeModal = useOnboardingStore((s) => s.closeModal);
	const completeOnboarding = useOnboardingStore((s) => s.completeOnboarding);

	const [step, setStep] = useState<OnboardingStep>(1);
	const state = useOnboardingLoader(open);
	const { saving, probes, runTest, pickWorkspace, pickVault, handleFinish } = useOnboardingActions(
		open,
		state,
		completeOnboarding,
	);

	const splashActive = useSyncExternalStore(subscribeSplashActive, isSplashActive, () => false);

	useEffect(() => {
		if (splashActive) return;
		if (document.querySelector('[data-testid="drone-splash"]')) return;
		if (shouldAutoOpenOnboarding()) openModal();
	}, [splashActive, openModal]);

	useEffect(() => {
		if (!open) return;
		setStep(1);
	}, [open]);

	const probing = state.loading || (step === 1 && Object.values(probes).some((probe) => probe === "testing"));

	return (
		<EditorialModal
			open={open}
			size="lg"
			className="v2-onboarding"
			testId="v2-onboarding-dialog"
			title={`${t("firstRun.wizard.title")} · ${t(stepTitleKey(step))}`}
			badgeText={t("firstRun.wizard.stepProgress", { current: step, total: 3 })}
			onClose={closeModal}
			footer={
				<OnboardingFooter
					step={step}
					probing={probing}
					saving={saving}
					onSkip={completeOnboarding}
					onPrev={() => setStep((s) => (s === 3 ? 2 : 1))}
					onNext={() => setStep((s) => (s === 1 ? 2 : 3))}
					onFinish={() => void handleFinish()}
				/>
			}
		>
			<OnboardingStepsBar step={step} />
			<OnboardingBody
				step={step}
				state={state}
				probes={probes}
				onTest={runTest}
				onOpenSettings={() => {
					closeModal();
					useSettingsStore.getState().openWith("models");
				}}
				onPickWorkspace={pickWorkspace}
				onPickVault={pickVault}
			/>
		</EditorialModal>
	);
}
