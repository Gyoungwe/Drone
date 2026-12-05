import { useEffect, useId, useRef, useState, useSyncExternalStore } from "react";
import { CloseIcon } from "../../components/icons";
import { Button } from "../../components/ui/Button";
import { useT } from "../../i18n";
import { isSplashActive, subscribeSplashActive } from "../../splash";
import { useSettingsStore } from "../../stores/settings";
import { KnowledgeStep, ProvidersStep, WorkspaceEnvStep } from "./OnboardingSteps";
import { useOnboardingActions, useOnboardingDialogSync, useOnboardingLoader } from "./onboarding-hooks";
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

function OnboardingHeader({
	step,
	titleId,
	onClose,
}: {
	step: OnboardingStep;
	titleId: string;
	onClose: () => void;
}) {
	const t = useT();
	return (
		<>
			<header className="v2-ob-head">
				<div className="v2-ob-head-meta">
					<span className="v2-ob-step-badge">
						{t("firstRun.wizard.stepProgress", { current: step, total: 3 })}
					</span>
					<h1 id={titleId} className="v2-ob-title">
						{t("firstRun.wizard.title")} · {t(stepTitleKey(step))}
					</h1>
				</div>
				<button
					type="button"
					className="v2-ob-close"
					aria-label={t("workbench.modal.close")}
					onClick={onClose}
				>
					<CloseIcon />
				</button>
			</header>
			<div className="v2-ob-steps" aria-hidden="true">
				{([1, 2, 3] as const).map((idx) => (
					<span key={idx} className={`v2-ob-step-bar${idx <= step ? " is-active" : ""}`} />
				))}
			</div>
		</>
	);
}

function OnboardingFooter({
	step,
	saving,
	onSkip,
	onPrev,
	onNext,
	onFinish,
}: {
	step: OnboardingStep;
	saving: boolean;
	onSkip: () => void;
	onPrev: () => void;
	onNext: () => void;
	onFinish: () => void;
}) {
	const t = useT();
	return (
		<footer className="v2-ob-foot">
			<Button size="sm" variant="ghost" onClick={onSkip}>
				{t("firstRun.wizard.skip")}
			</Button>
			<div className="v2-ob-foot-actions">
				{step > 1 && (
					<Button size="sm" variant="secondary" onClick={onPrev}>
						{t("firstRun.wizard.prev")}
					</Button>
				)}
				{step < 3 ? (
					<Button size="sm" variant="primary" onClick={onNext}>
						{t("firstRun.wizard.next")}
					</Button>
				) : (
					<Button size="sm" variant="primary" disabled={saving} onClick={onFinish}>
						{saving ? t("firstRun.wizard.saving") : t("firstRun.wizard.finish")}
					</Button>
				)}
			</div>
		</footer>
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
	const titleId = useId();
	const dialogRef = useRef<HTMLDialogElement>(null);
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

	useOnboardingDialogSync(open, dialogRef);

	return (
		<dialog
			ref={dialogRef}
			tabIndex={-1}
			className="v2-onboarding"
			closedby="any"
			aria-labelledby={titleId}
			data-testid="v2-onboarding-dialog"
			onClose={() => {
				if (useOnboardingStore.getState().open) closeModal();
			}}
		>
			<OnboardingHeader step={step} titleId={titleId} onClose={closeModal} />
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
			<OnboardingFooter
				step={step}
				saving={saving}
				onSkip={completeOnboarding}
				onPrev={() => setStep((s) => (s === 3 ? 2 : 1))}
				onNext={() => setStep((s) => (s === 1 ? 2 : 3))}
				onFinish={() => void handleFinish()}
			/>
		</dialog>
	);
}
