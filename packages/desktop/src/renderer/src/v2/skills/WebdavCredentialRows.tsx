import type { ExtensionCredentialStatus } from "@drone/shared";
import { useState } from "react";
import { getPi } from "../../api";
import { useT } from "../../i18n";
import { stripIpcErrorPrefix } from "../../lib/format";
import { pushToast } from "../../stores/toasts";
import { SettingRow, StatusChip } from "../settings/parts";

function useWebdavForm(
	onStatus: (next: ExtensionCredentialStatus) => void,
	onError: (msg: string | null) => void,
) {
	const [endpoint, setEndpoint] = useState("");
	const [user, setUser] = useState("");
	const [pass, setPass] = useState("");
	const [saving, setSaving] = useState(false);

	const run = async (
		work: () => Promise<ExtensionCredentialStatus>,
		toastKey: "webdavSavedToast" | "webdavClearedToast",
	) => {
		setSaving(true);
		onError(null);
		try {
			onStatus(await work());
			if (toastKey === "webdavSavedToast") {
				setUser("");
				setPass("");
			}
			pushToast("info", `skillsConnections.v2.knowledge.${toastKey}`);
		} catch (e) {
			onError(stripIpcErrorPrefix(e instanceof Error ? e.message : String(e)));
		} finally {
			setSaving(false);
		}
	};

	const save = () =>
		endpoint.trim() && user.trim() && pass.trim()
			? run(
					() =>
						getPi().saveWebdavCredential({
							endpoint: endpoint.trim(),
							username: user.trim(),
							password: pass,
						}),
					"webdavSavedToast",
				)
			: Promise.resolve();
	const clear = (origin: string) => run(() => getPi().clearWebdavCredential(origin), "webdavClearedToast");

	return { endpoint, setEndpoint, user, setUser, pass, setPass, saving, save, clear };
}

export function WebdavCredentialRows({
	status,
	busy,
	onStatus,
	onError,
}: {
	status: ExtensionCredentialStatus | null;
	busy: boolean;
	onStatus: (next: ExtensionCredentialStatus) => void;
	onError: (msg: string | null) => void;
}) {
	const t = useT();
	const form = useWebdavForm(onStatus, onError);
	const origins = status?.webdavOrigins ?? [];
	const hasSaved = origins.length > 0;
	const canSave = Boolean(
		!busy && !form.saving && form.endpoint.trim() && form.user.trim() && form.pass.trim() && status?.keychain,
	);

	return (
		<>
			<SettingRow
				title={t("skillsConnections.v2.knowledge.webdavLabel")}
				hint={
					status && !status.keychain
						? t("skillsConnections.v2.cred.noKeychain")
						: hasSaved
							? origins.join(", ")
							: t("skillsConnections.v2.knowledge.webdavHint")
				}
				control={
					<StatusChip tone={hasSaved ? "ok" : "idle"}>
						{t(hasSaved ? "skillsConnections.v2.cred.on" : "skillsConnections.v2.cred.off")}
					</StatusChip>
				}
			/>
			<SettingRow
				title={t("skillsConnections.v2.knowledge.webdavEndpoint")}
				control={
					<input
						className="v2-set-input"
						type="url"
						placeholder="https://dav.example.com"
						value={form.endpoint}
						onChange={(e) => form.setEndpoint(e.target.value)}
						data-testid="v2-kb-webdav-endpoint"
					/>
				}
			/>
			<SettingRow
				title={t("skillsConnections.v2.knowledge.webdavUser")}
				control={
					<input
						className="v2-set-input"
						type="text"
						value={form.user}
						onChange={(e) => form.setUser(e.target.value)}
						data-testid="v2-kb-webdav-user"
					/>
				}
			/>
			<SettingRow
				title={t("skillsConnections.v2.knowledge.webdavPass")}
				control={
					<div className="v2-kn-row">
						<input
							className="v2-set-input"
							type="password"
							value={form.pass}
							onChange={(e) => form.setPass(e.target.value)}
							data-testid="v2-kb-webdav-pass"
						/>
						<button type="button" className="v2-cap-btn" disabled={!canSave} onClick={() => void form.save()}>
							{t("skillsConnections.v2.cred.save")}
						</button>
						{hasSaved && (
							<button
								type="button"
								className="v2-cap-btn"
								disabled={busy || form.saving}
								onClick={() => void form.clear(origins[0] ?? "")}
							>
								{t("skillsConnections.v2.cred.forget")}
							</button>
						)}
					</div>
				}
			/>
		</>
	);
}
