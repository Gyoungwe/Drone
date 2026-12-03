import type { ExtensionCredentialStatus, ZoteroCredentialInput } from "@drone/shared";
import { useEffect, useState } from "react";
import { getPi } from "../../api";
import { useT } from "../../i18n";
import { Rows, Segmented, SettingRow, StatusChip } from "../settings/parts";

type Form = Required<Pick<ZoteroCredentialInput, "apiKey" | "libraryId" | "localApiKey">> & {
	libraryType: "user" | "group";
};
const EMPTY: Form = { apiKey: "", libraryType: "user", libraryId: "", localApiKey: "" };

/** Non-empty fields only: an empty field leaves the extension's own settings / environment in charge. */
export function zoteroInput(form: Form): ZoteroCredentialInput | null {
	const input: ZoteroCredentialInput = {};
	if (form.apiKey.trim()) input.apiKey = form.apiKey.trim();
	if (form.libraryId.trim()) input.libraryId = form.libraryId.trim();
	if (input.libraryId) input.libraryType = form.libraryType;
	if (form.localApiKey.trim()) input.localApiKey = form.localApiKey.trim();
	return Object.keys(input).length ? input : null;
}

/**
 * Zotero login for pi-research, kept in the system keychain by the host and answered to
 * `pi-research:credential`. The secret is write-only here: the page shows saved / not saved.
 */
export function ZoteroCredentialPanel() {
	const t = useT();
	const [status, setStatus] = useState<ExtensionCredentialStatus | null>(null);
	const [form, setForm] = useState<Form>(EMPTY);
	const [error, setError] = useState<string | null>(null);
	useEffect(() => {
		void getPi()
			.getExtensionCredentialStatus()
			.then(setStatus, (e) => setError(String(e)));
	}, []);
	const run = (action: Promise<ExtensionCredentialStatus>) =>
		action.then(
			(next) => {
				setStatus(next);
				setForm(EMPTY);
				setError(null);
			},
			(e) => setError(e instanceof Error ? e.message : String(e)),
		);
	const field = (key: "apiKey" | "libraryId" | "localApiKey", secret = false) => (
		<input
			className="v2-set-input"
			type={secret ? "password" : "text"}
			value={form[key]}
			onChange={(event) => setForm({ ...form, [key]: event.target.value })}
			data-testid={`zotero-${key}`}
		/>
	);
	const input = zoteroInput(form);
	return (
		<div className="v2-cred-panel" data-testid="v2-zotero-credentials">
			<Rows>
				<SettingRow
					title={t("skillsConnections.v2.cred.saved")}
					hint={status && !status.keychain ? t("skillsConnections.v2.cred.noKeychain") : undefined}
					control={
						<StatusChip tone={status?.zotero ? "ok" : "idle"}>
							{t(status?.zotero ? "skillsConnections.v2.cred.on" : "skillsConnections.v2.cred.off")}
						</StatusChip>
					}
				/>
				<SettingRow title={t("skillsConnections.v2.cred.apiKey")} control={field("apiKey", true)} />
				<SettingRow
					title={t("skillsConnections.v2.cred.libraryType")}
					control={
						<Segmented
							value={form.libraryType}
							label={t("skillsConnections.v2.cred.libraryType")}
							options={[
								{ value: "user", label: t("skillsConnections.v2.cred.user") },
								{ value: "group", label: t("skillsConnections.v2.cred.group") },
							]}
							onChange={(libraryType) => setForm({ ...form, libraryType })}
						/>
					}
				/>
				<SettingRow title={t("skillsConnections.v2.cred.libraryId")} control={field("libraryId")} />
				<SettingRow
					title={t("skillsConnections.v2.cred.localApiKey")}
					hint={t("skillsConnections.v2.cred.localHint")}
					control={field("localApiKey", true)}
				/>
			</Rows>
			{error && (
				<p role="alert" className="v2-cap-note">
					{error}
				</p>
			)}
			<div className="v2-cred-actions">
				<button
					type="button"
					className="v2-cap-btn is-primary"
					disabled={!input || !status?.keychain}
					onClick={() => void run(getPi().saveZoteroCredential(input))}
				>
					{t("skillsConnections.v2.cred.save")}
				</button>
				<button
					type="button"
					className="v2-cap-btn"
					disabled={!status?.zotero}
					onClick={() => void run(getPi().saveZoteroCredential(null))}
				>
					{t("skillsConnections.v2.cred.forget")}
				</button>
			</div>
		</div>
	);
}
