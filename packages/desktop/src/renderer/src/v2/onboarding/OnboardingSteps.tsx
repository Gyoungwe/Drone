import type { HostEnvironment, ProviderInfo } from "@drone/shared";
import { useId, useState } from "react";
import { Button } from "../../components/ui/Button";
import { useT } from "../../i18n";
import { Select } from "../primitives";
import {
	formatRamGb,
	isAuthExpiryError,
	type KnowledgeMode,
	type ProviderProbeState,
	pickKeyEnvTools,
	summarizeProviders,
	type WorkspaceMode,
} from "./onboarding-model";

type T = ReturnType<typeof useT>;

function ProviderProbeStatus({ state, t }: { state: ProviderProbeState | undefined; t: T }) {
	if (!state) return null;
	if (state === "testing") {
		return <span className="v2-ob-probe-msg">{t("firstRun.wizard.step1.testing")}</span>;
	}
	if (state.ok) {
		const label = state.modelId
			? t("firstRun.wizard.step1.testPassModel", { model: state.modelId })
			: t("firstRun.wizard.step1.testPass");
		return <span className="v2-ob-probe-msg is-ok">{label}</span>;
	}
	if (isAuthExpiryError(state.error)) {
		return (
			<span className="v2-ob-probe-msg is-warn" role="alert">
				{t("firstRun.wizard.step1.testExpired")}
			</span>
		);
	}
	return (
		<span className="v2-ob-probe-msg is-err" role="alert">
			{t("firstRun.wizard.step1.testFailed", { error: state.error ?? "unknown" })}
		</span>
	);
}

export function ProvidersStep({
	providers,
	probes,
	onTest,
	onOpenSettings,
}: {
	providers: readonly ProviderInfo[];
	probes: Record<string, ProviderProbeState>;
	onTest: (providerId: string) => void;
	onOpenSettings: () => void;
}) {
	const t = useT();
	const [selectedProviderId, setSelectedProviderId] = useState("");
	const { configured, unconfigured } = summarizeProviders(providers);
	return (
		<>
			<p className="v2-ob-subtitle">{t("firstRun.wizard.step1.subtitle")}</p>
			<div className="v2-ob-summary-bar">
				<span className="v2-chip">
					{t("firstRun.wizard.step1.configuredCount", { count: configured.length })}
				</span>
				<span className="v2-chip">
					{t("firstRun.wizard.step1.unconfiguredCount", { count: unconfigured.length })}
				</span>
				<Button size="sm" variant="secondary" onClick={onOpenSettings}>
					{t("firstRun.wizard.step1.openModelSettings")}
				</Button>
			</div>
			{configured.length === 0 ? (
				<p className="v2-ob-muted-group">{t("firstRun.wizard.step1.empty")}</p>
			) : (
				<ul className="v2-ob-list" data-testid="v2-ob-configured-providers">
					{configured.map((provider) => {
						const probe = probes[provider.id];
						return (
							<li key={provider.id} className="v2-ob-provider-row">
								<div className="v2-ob-provider-info">
									<div className="v2-ob-provider-name">
										<span>{provider.name || provider.id}</span>
										<span className="v2-chip">{t("firstRun.wizard.step1.configured")}</span>
										{provider.oauth && <span className="v2-chip">{t("firstRun.wizard.step1.oauthTag")}</span>}
									</div>
									<ProviderProbeStatus state={probe} t={t} />
								</div>
								<Button
									size="sm"
									variant="secondary"
									disabled={probe === "testing"}
									onClick={() => onTest(provider.id)}
								>
									{probe === "testing"
										? t("firstRun.wizard.step1.testing")
										: t("firstRun.wizard.step1.testAction")}
								</Button>
							</li>
						);
					})}
				</ul>
			)}
			{unconfigured.length > 0 && (
				<div className="v2-ob-add-provider" data-testid="v2-ob-unconfigured-providers">
					<Select
						size="sm"
						className="v2-ob-select"
						label={t("firstRun.wizard.step1.selectProviderLabel")}
						value={selectedProviderId}
						options={[
							{ value: "", label: t("firstRun.wizard.step1.selectProviderPlaceholder") },
							...unconfigured.map((provider) => ({
								value: provider.id,
								label: provider.name || provider.id,
							})),
						]}
						onChange={setSelectedProviderId}
					/>
					<Button size="sm" variant="secondary" disabled={!selectedProviderId} onClick={onOpenSettings}>
						{t("firstRun.wizard.step1.configureSelected")}
					</Button>
				</div>
			)}
		</>
	);
}

function LocalEnvCard({
	hostEnv,
	remoteHostCount,
}: {
	hostEnv: HostEnvironment | null;
	remoteHostCount: number;
}) {
	const t = useT();
	const keyTools = hostEnv ? pickKeyEnvTools(hostEnv.tools) : [];
	return (
		<section className="v2-ob-env-box" data-testid="v2-ob-env-box">
			<div className="v2-ob-env-head">
				<span className="v2-ob-option-title">{t("firstRun.wizard.step2.envTitle")}</span>
				{hostEnv && (
					<span className="v2-ob-env-hw">
						{t("firstRun.wizard.step2.envHardware", {
							cores: hostEnv.cpu.cores,
							freeRam: formatRamGb(hostEnv.memory.freeBytes),
							totalRam: formatRamGb(hostEnv.memory.totalBytes),
						})}
					</span>
				)}
			</div>
			{keyTools.length > 0 && (
				<div className="v2-ob-env-tools" data-testid="v2-ob-env-tools">
					{keyTools.map((tool) => (
						<span key={tool.id} className={`v2-ob-env-badge${tool.version ? " is-ok" : " is-missing"}`}>
							<span className={`v2-ob-env-dot${tool.version ? " is-ok" : ""}`} aria-hidden="true" />
							<span>{tool.label}</span>
							<span className="v2-ob-env-ver">{tool.version ?? t("firstRun.wizard.step2.toolMissing")}</span>
						</span>
					))}
				</div>
			)}
			<p className="v2-ob-env-ssh" data-testid="v2-ob-env-ssh">
				{remoteHostCount > 0
					? t("firstRun.wizard.step2.sshFound", { count: remoteHostCount })
					: t("firstRun.wizard.step2.sshLocalOnly")}
			</p>
		</section>
	);
}

export function WorkspaceEnvStep({
	mode,
	workspacePath,
	hostEnv,
	remoteHostCount,
	onModeChange,
	onPickWorkspace,
}: {
	mode: WorkspaceMode;
	workspacePath: string | null;
	hostEnv: HostEnvironment | null;
	remoteHostCount: number;
	onModeChange: (next: WorkspaceMode) => void;
	onPickWorkspace: () => void;
}) {
	const t = useT();
	return (
		<>
			<p className="v2-ob-subtitle">{t("firstRun.wizard.step2.subtitle")}</p>
			<label className={`v2-ob-option${mode === "project" ? " is-selected" : ""}`}>
				<input
					type="radio"
					name="v2-ob-workspace-mode"
					checked={mode === "project"}
					onChange={() => onModeChange("project")}
				/>
				<span className="v2-ob-option-content">
					<span className="v2-ob-option-title">{t("firstRun.wizard.step2.projectTitle")}</span>
					<span className="v2-ob-option-desc">{t("firstRun.wizard.step2.projectDesc")}</span>
					<div className="v2-ob-path-box">
						<Button size="sm" variant="secondary" onClick={onPickWorkspace}>
							{t("firstRun.wizard.step2.pickFolder")}
						</Button>
					</div>
					<span className="v2-ob-path-text" data-testid="v2-ob-workspace-path">
						{workspacePath
							? t("firstRun.wizard.step2.selectedPath", { path: workspacePath })
							: t("firstRun.wizard.step2.noPathSelected")}
					</span>
				</span>
			</label>
			<label className={`v2-ob-option${mode === "daily" ? " is-selected" : ""}`}>
				<input
					type="radio"
					name="v2-ob-workspace-mode"
					checked={mode === "daily"}
					onChange={() => onModeChange("daily")}
				/>
				<span className="v2-ob-option-content">
					<span className="v2-ob-option-title">{t("firstRun.wizard.step2.dailyTitle")}</span>
					<span className="v2-ob-option-desc">{t("firstRun.wizard.step2.dailyDesc")}</span>
				</span>
			</label>
			<LocalEnvCard hostEnv={hostEnv} remoteHostCount={remoteHostCount} />
		</>
	);
}

export function KnowledgeStep({
	mode,
	vaultPath,
	formalVault,
	contactEmail,
	suggestedEmail,
	onModeChange,
	onPickFolder,
	onUseFormalVault,
	onContactEmailChange,
}: {
	mode: KnowledgeMode;
	vaultPath: string | null;
	formalVault: string | null;
	contactEmail: string;
	suggestedEmail: string | null;
	onModeChange: (next: KnowledgeMode) => void;
	onPickFolder: () => void;
	onUseFormalVault: (path: string) => void;
	onContactEmailChange: (next: string) => void;
}) {
	const t = useT();
	const emailId = useId();
	return (
		<>
			<p className="v2-ob-subtitle">{t("firstRun.wizard.step3.subtitle")}</p>
			<label className={`v2-ob-option${mode === "enable" ? " is-selected" : ""}`}>
				<input
					type="radio"
					name="v2-ob-knowledge-mode"
					checked={mode === "enable"}
					onChange={() => onModeChange("enable")}
				/>
				<span className="v2-ob-option-content">
					<span className="v2-ob-option-title">{t("firstRun.wizard.step3.enableTitle")}</span>
					<span className="v2-ob-option-desc">{t("firstRun.wizard.step3.enableDesc")}</span>
					<div className="v2-ob-path-box">
						<Button size="sm" variant="secondary" onClick={onPickFolder}>
							{t("firstRun.wizard.step3.pickFolder")}
						</Button>
						{formalVault && formalVault !== vaultPath && (
							<Button size="sm" variant="ghost" onClick={() => onUseFormalVault(formalVault)}>
								{t("firstRun.wizard.step3.useFormalVault", { path: formalVault })}
							</Button>
						)}
					</div>
					<span className="v2-ob-path-text" data-testid="v2-ob-vault-path">
						{vaultPath
							? t("firstRun.wizard.step3.selectedPath", { path: vaultPath })
							: t("firstRun.wizard.step3.noPathSelected")}
					</span>
				</span>
			</label>
			<label className={`v2-ob-option${mode === "disable" ? " is-selected" : ""}`}>
				<input
					type="radio"
					name="v2-ob-knowledge-mode"
					checked={mode === "disable"}
					onChange={() => onModeChange("disable")}
				/>
				<span className="v2-ob-option-content">
					<span className="v2-ob-option-title">{t("firstRun.wizard.step3.disableTitle")}</span>
					<span className="v2-ob-option-desc">{t("firstRun.wizard.step3.disableDesc")}</span>
				</span>
			</label>
			<section className="v2-ob-email-box" data-testid="v2-ob-email-box">
				<label htmlFor={emailId} className="v2-ob-option-title">
					{t("firstRun.wizard.step3.emailLabel")}
				</label>
				<p className="v2-ob-option-desc">{t("firstRun.wizard.step3.emailDesc")}</p>
				<div className="v2-ob-email-row">
					<input
						id={emailId}
						type="email"
						className="v2-ob-input"
						autoComplete="email"
						spellCheck={false}
						placeholder={t("firstRun.wizard.step3.emailPlaceholder")}
						value={contactEmail}
						onChange={(e) => onContactEmailChange(e.target.value)}
					/>
					{!contactEmail.trim() && suggestedEmail && (
						<Button
							size="sm"
							variant="secondary"
							data-testid="v2-ob-fill-email"
							onClick={() => onContactEmailChange(suggestedEmail)}
						>
							{t("firstRun.wizard.step3.fillSuggestedEmail", { email: suggestedEmail })}
						</Button>
					)}
				</div>
			</section>
		</>
	);
}
