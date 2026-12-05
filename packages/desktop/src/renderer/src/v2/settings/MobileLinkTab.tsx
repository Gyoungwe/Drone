import { useEffect, useMemo, useState } from "react";
import { Switch } from "../../components/ui/Switch";
import { useT } from "../../i18n";
import { useSettingsStore } from "../../stores/settings";
import { pushToast } from "../../stores/toasts";
import { useMobileNavStore } from "../mobile/use-mobile-layout";
import {
	buildQrPreviewCells,
	generatePairingOtp,
	type MobileAccessMode,
	useMobileLinkPrefs,
} from "./mobile-link-prefs";
import { GroupLabel, PanelHeader, Rows, Segmented, SettingRow } from "./parts";
import "./mobile-link.css";

const OTP_TTL_SECONDS = 60;

const DESKTOP_ONLY_KEYS = [
	"mobileV2.settings.isolatedApiKeys",
	"mobileV2.settings.isolatedExtensions",
	"mobileV2.settings.isolatedCustomBots",
	"mobileV2.settings.isolatedSshHosts",
	"mobileV2.settings.isolatedFullAccess",
] as const;

function QrPreviewSvg({ seed, label }: { seed: string; label: string }) {
	const cells = useMemo(() => buildQrPreviewCells(seed), [seed]);
	return (
		<svg
			width="112"
			height="112"
			viewBox="0 0 21 21"
			role="img"
			aria-label={label}
			className="v2-mlink-qr-svg"
		>
			<rect width="21" height="21" fill="var(--color-surface)" />
			{cells.map((cell) => (
				<rect key={cell.id} x={cell.x} y={cell.y} width="1" height="1" fill="var(--color-ink)" />
			))}
		</svg>
	);
}

function PairingCard() {
	const t = useT();
	const enabled = useMobileLinkPrefs((s) => s.enabled);
	const forcedPreview = useMobileNavStore((s) => s.forcedPreview);
	const setForcedPreview = useMobileNavStore((s) => s.setForcedPreview);
	const [otp, setOtp] = useState(() => generatePairingOtp());
	const [secondsLeft, setSecondsLeft] = useState(OTP_TTL_SECONDS);

	useEffect(() => {
		const timer = setInterval(() => {
			setSecondsLeft((prev) => (prev > 0 ? prev - 1 : 0));
		}, 1000);
		return () => clearInterval(timer);
	}, []);

	const refreshOtp = () => {
		setOtp(generatePairingOtp());
		setSecondsLeft(OTP_TTL_SECONDS);
	};

	const toggleMobilePreview = () => {
		const next = !forcedPreview;
		setForcedPreview(next);
		if (next) useSettingsStore.getState().setOpen(false);
	};

	return (
		<div className={`v2-mlink-pair-card${enabled ? "" : " is-dim"}`} data-testid="v2-mlink-pair-card">
			<div className="v2-mlink-qr-box">
				<QrPreviewSvg seed={otp} label={t("mobileV2.settings.qrLabel")} />
			</div>
			<div className="v2-mlink-pair-info">
				<div className="v2-mlink-otp-row">
					<span className="v2-mlink-otp-label">{t("mobileV2.settings.qrCodeLabel")}</span>
					<code className="v2-mlink-otp-code" data-testid="v2-mlink-otp-code">
						{otp}
					</code>
					<span className={`v2-mlink-otp-ttl${secondsLeft === 0 ? " is-expired" : ""}`}>
						{secondsLeft > 0
							? t("mobileV2.settings.qrCountdown", { seconds: secondsLeft })
							: t("mobileV2.settings.qrExpired")}
					</span>
				</div>
				<p className="v2-mlink-note">{t("mobileV2.settings.gatewayHonestNote")}</p>
				<div className="v2-mlink-pair-actions">
					<button
						type="button"
						className="v2-set-btn"
						data-testid="v2-mlink-refresh-otp"
						onClick={refreshOtp}
					>
						{t("mobileV2.settings.refreshOtp")}
					</button>
					<button
						type="button"
						className="v2-set-btn is-primary"
						data-testid="v2-mlink-preview-mobile"
						onClick={toggleMobilePreview}
					>
						{forcedPreview ? t("mobileV2.settings.exitPreviewMobile") : t("mobileV2.settings.previewMobile")}
					</button>
				</div>
			</div>
		</div>
	);
}

const notifySaved = (detail: string) => pushToast("info", "settings.v2.saved", detail);

function ChannelsSection() {
	const t = useT();
	const channels = useMobileLinkPrefs((s) => s.channels);
	const setChannel = useMobileLinkPrefs((s) => s.setChannel);
	return (
		<>
			<GroupLabel>{t("mobileV2.settings.channelsGroup")}</GroupLabel>
			<Rows>
				<SettingRow
					title={t("mobileV2.settings.lanTitle")}
					hint={t("mobileV2.settings.lanHint")}
					control={
						<Switch
							id="v2-mlink-lan"
							checked={channels.lan}
							aria-label={t("mobileV2.settings.lanTitle")}
							onCheckedChange={(next) => {
								setChannel("lan", next);
								notifySaved(t("mobileV2.settings.lanTitle"));
							}}
						/>
					}
				/>
				<SettingRow
					title={t("mobileV2.settings.tailscaleTitle")}
					hint={t("mobileV2.settings.tailscaleHint")}
					control={
						<Switch
							id="v2-mlink-tailscale"
							checked={channels.tailscale}
							aria-label={t("mobileV2.settings.tailscaleTitle")}
							onCheckedChange={(next) => {
								setChannel("tailscale", next);
								notifySaved(t("mobileV2.settings.tailscaleTitle"));
							}}
						/>
					}
				/>
				<SettingRow
					title={t("mobileV2.settings.cloudflareTitle")}
					hint={t("mobileV2.settings.cloudflareHint")}
					control={
						<Switch
							id="v2-mlink-cloudflare"
							checked={channels.cloudflareTunnel}
							aria-label={t("mobileV2.settings.cloudflareTitle")}
							onCheckedChange={(next) => {
								setChannel("cloudflareTunnel", next);
								notifySaved(t("mobileV2.settings.cloudflareTitle"));
							}}
						/>
					}
				/>
			</Rows>
		</>
	);
}

function GateSection() {
	const t = useT();
	const accessMode = useMobileLinkPrefs((s) => s.accessMode);
	const setAccessMode = useMobileLinkPrefs((s) => s.setAccessMode);
	return (
		<>
			<GroupLabel>{t("mobileV2.settings.gateGroup")}</GroupLabel>
			<Rows>
				<SettingRow
					title={t("mobileV2.settings.accessModeTitle")}
					hint={t("mobileV2.settings.accessModeHint")}
					control={
						<Segmented<MobileAccessMode>
							label={t("mobileV2.settings.accessModeTitle")}
							value={accessMode}
							options={[
								{ value: "collaborate", label: t("mobileV2.settings.modeCollaborate") },
								{ value: "readonly", label: t("mobileV2.settings.modeReadonly") },
							]}
							onChange={(next) => {
								setAccessMode(next);
								notifySaved(
									next === "readonly"
										? t("mobileV2.settings.modeReadonly")
										: t("mobileV2.settings.modeCollaborate"),
								);
							}}
						/>
					}
				/>
			</Rows>
			<div className="v2-mlink-isolated" data-testid="v2-mlink-desktop-only">
				<div className="v2-mlink-isolated-title">{t("mobileV2.settings.desktopOnlyTitle")}</div>
				<p className="v2-mlink-isolated-hint">{t("mobileV2.settings.desktopOnlyHint")}</p>
				<div className="v2-mlink-isolated-badges">
					{DESKTOP_ONLY_KEYS.map((key) => (
						<span key={key} className="v2-mlink-badge">
							{t(key)}
						</span>
					))}
				</div>
			</div>
		</>
	);
}

/** 桌面端「设置 › 手机互联」页：扫码配对预览、跨网通道、双闸门权限隔离与已授权设备列表。 */
export function MobileLinkTab() {
	const t = useT();
	const enabled = useMobileLinkPrefs((s) => s.enabled);
	const setEnabled = useMobileLinkPrefs((s) => s.setEnabled);

	return (
		<section
			id="v2-settings-panel-mobile"
			role="tabpanel"
			aria-labelledby="v2-settings-tab-mobile"
			aria-label={t("mobileV2.settings.title")}
			data-testid="v2-settings-mobile"
		>
			<PanelHeader title={t("mobileV2.settings.title")} description={t("mobileV2.settings.description")} />
			<GroupLabel>{t("mobileV2.settings.pairingGroup")}</GroupLabel>
			<Rows>
				<SettingRow
					title={t("mobileV2.settings.enableTitle")}
					hint={t("mobileV2.settings.enableHint")}
					control={
						<Switch
							id="v2-mlink-enable"
							checked={enabled}
							aria-label={t("mobileV2.settings.enableTitle")}
							onCheckedChange={(next) => {
								setEnabled(next);
								notifySaved(t("mobileV2.settings.enableTitle"));
							}}
						/>
					}
				/>
			</Rows>
			<PairingCard />
			<ChannelsSection />
			<GateSection />
			<GroupLabel>{t("mobileV2.settings.devicesGroup")}</GroupLabel>
			<div className="v2-mlink-devices-empty" data-testid="v2-mlink-devices-empty">
				{t("mobileV2.settings.devicesEmpty")}
			</div>
		</section>
	);
}
