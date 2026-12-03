import type { InstitutionalSaveInput, InstitutionalStatus } from "@drone/shared";
import { useEffect, useState } from "react";
import { getPi } from "../../api";
import { useT } from "../../i18n";
import { Rows, Segmented, SettingRow, StatusChip } from "../settings/parts";

type Form = Required<InstitutionalSaveInput>;
type Text = "institutionName" | "ezproxyTemplate" | "openUrlResolver";

/** The editable part of a saved configuration. */
export function institutionForm(status: InstitutionalStatus): Form {
	const { config } = status;
	return {
		institutionName: config.institutionName ?? "",
		ezproxyTemplate: config.ezproxyTemplate ?? "",
		openUrlResolver: config.openUrlResolver ?? "",
		autoDownloadEnabled: config.autoDownloadEnabled,
		perTaskLimit: config.perTaskLimit,
	};
}

function InstitutionalFields({
	status,
	form,
	onChange,
}: {
	status: InstitutionalStatus;
	form: Form;
	onChange: (form: Form) => void;
}) {
	const t = useT();
	const text = (key: Text) => (
		<input
			className="v2-set-input"
			value={form[key]}
			onChange={(event) => onChange({ ...form, [key]: event.target.value })}
			data-testid={`institution-${key}`}
		/>
	);
	const onOff = [
		{ value: "on", label: t("skillsConnections.v2.cred.on") },
		{ value: "off", label: t("skillsConnections.v2.cred.off") },
	] as const;
	return (
		<Rows>
			<SettingRow
				title={t("skillsConnections.v2.cred.loggedIn")}
				control={
					<StatusChip tone={status.loggedIn ? "ok" : "idle"}>
						{t(status.loggedIn ? "skillsConnections.v2.cred.on" : "skillsConnections.v2.cred.off")}
					</StatusChip>
				}
			/>
			<SettingRow title={t("skillsConnections.v2.cred.institutionName")} control={text("institutionName")} />
			<SettingRow
				title={t("skillsConnections.v2.cred.ezproxy")}
				hint={t("skillsConnections.v2.cred.ezproxyHint")}
				control={text("ezproxyTemplate")}
			/>
			<SettingRow title={t("skillsConnections.v2.cred.openUrl")} control={text("openUrlResolver")} />
			<SettingRow
				title={t("skillsConnections.v2.cred.autoDownload")}
				control={
					<Segmented
						value={form.autoDownloadEnabled ? "on" : "off"}
						label={t("skillsConnections.v2.cred.autoDownload")}
						options={onOff}
						onChange={(value) => onChange({ ...form, autoDownloadEnabled: value === "on" })}
					/>
				}
			/>
		</Rows>
	);
}

/** Institutional access (EZproxy / OpenURL / login session), the host's own configuration page. */
export function InstitutionalPanel() {
	const t = useT();
	const [status, setStatus] = useState<InstitutionalStatus | null>(null);
	const [form, setForm] = useState<Form | null>(null);
	const [error, setError] = useState<string | null>(null);
	const apply = (next: InstitutionalStatus) => {
		setStatus(next);
		setForm(institutionForm(next));
		setError(null);
	};
	const fail = (e: unknown) => setError(e instanceof Error ? e.message : String(e));
	useEffect(() => {
		void getPi()
			.getInstitutionalStatus()
			.then(
				(next) => {
					setStatus(next);
					setForm(institutionForm(next));
				},
				(e) => setError(e instanceof Error ? e.message : String(e)),
			);
	}, []);
	if (!status || !form) return error ? <p role="alert">{error}</p> : null;
	return (
		<div className="v2-cred-panel" data-testid="v2-institutional">
			<InstitutionalFields status={status} form={form} onChange={setForm} />
			{error && (
				<p role="alert" className="v2-cap-note">
					{error}
				</p>
			)}
			<div className="v2-cred-actions">
				<button
					type="button"
					className="v2-cap-btn is-primary"
					onClick={() => void getPi().saveInstitutionalConfig(form).then(apply, fail)}
				>
					{t("skillsConnections.v2.cred.save")}
				</button>
				<button
					type="button"
					className="v2-cap-btn"
					disabled={!status.electronAvailable}
					onClick={() => void getPi().openInstitutionalLogin().catch(fail)}
				>
					{t("skillsConnections.v2.cred.openLogin")}
				</button>
				<button
					type="button"
					className="v2-cap-btn"
					disabled={!status.session.hasSessionCookies}
					onClick={() => void getPi().clearInstitutionalSession().then(apply, fail)}
				>
					{t("skillsConnections.v2.cred.clearSession")}
				</button>
			</div>
		</div>
	);
}
