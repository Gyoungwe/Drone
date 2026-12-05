import { useEffect, useMemo, useState } from "react";
import { Switch } from "../../components/ui/Switch";
import { useT } from "../../i18n";
import { useSettingsStore } from "../../stores/settings";
import { pushToast } from "../../stores/toasts";
import { useMobileNavStore } from "../mobile/use-mobile-layout";
import { WorkbenchShell } from "../shell/WorkbenchShell";
import {
	buildQrPreviewCells,
	generatePairingOtp,
	type MobileAccessMode,
	useMobileLinkPrefs,
} from "./mobile-link-prefs";
import { GroupLabel, Rows, Segmented, SettingRow, StatusChip } from "./parts";
import "./settings.css";
import "../skills/skills.css";
import "./mobile-link.css";

const OTP_TTL_SECONDS = 60;

const DESKTOP_ONLY_KEYS = [
	"mobileV2.settings.isolatedApiKeys",
	"mobileV2.settings.isolatedExtensions",
	"mobileV2.settings.isolatedCustomBots",
	"mobileV2.settings.isolatedSshHosts",
	"mobileV2.settings.isolatedFullAccess",
] as const;

const notifySaved = (detail: string) => pushToast("info", "settings.v2.saved", detail);

function QrPreviewSvg({ seed, label }: { seed: string; label: string }) {
	const cells = useMemo(() => buildQrPreviewCells(seed), [seed]);
	return (
		<svg
			width="108"
			height="108"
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

function PairingStrip({ otp, secondsLeft }: { otp: string; secondsLeft: number }) {
	const t = useT();
	const enabled = useMobileLinkPrefs((s) => s.enabled);
	return (
		<div className={`v2-mlink-pair-strip${enabled ? "" : " is-dim"}`} data-testid="v2-mlink-pair-card">
			<QrPreviewSvg seed={otp} label={t("mobileV2.settings.qrLabel")} />
			<div className="v2-mlink-pair-info">
				<div className="v2-mlink-otp-row">
					<span className="v2-mlink-otp-label">{t("mobileV2.settings.qrCodeLabel")}</span>
					<code className="v2-mlink-otp-code" data-testid="v2-mlink-otp-code">
						{otp}
					</code>
					<StatusChip tone={secondsLeft > 0 ? (enabled ? "ok" : "idle") : "warn"}>
						{secondsLeft > 0
							? t("mobileV2.settings.qrCountdown", { seconds: secondsLeft })
							: t("mobileV2.settings.qrExpired")}
					</StatusChip>
				</div>
				<p className="v2-mlink-note">{t("mobileV2.settings.gatewayHonestNote")}</p>
			</div>
		</div>
	);
}

function ChannelsSection() {
	const t = useT();
	const channels = useMobileLinkPrefs((s) => s.channels);
	const setChannel = useMobileLinkPrefs((s) => s.setChannel);
	return (
		<>
			<GroupLabel>{t("mobileV2.settings.channelsGroup")}</GroupLabel>
			<Rows>
				<SettingRow
					title={<label htmlFor="v2-mlink-lan">{t("mobileV2.settings.lanTitle")}</label>}
					hint={t("mobileV2.settings.lanHint")}
					control={
						<Switch
							id="v2-mlink-lan"
							checked={channels.lan}
							onCheckedChange={(next) => {
								setChannel("lan", next);
								notifySaved(t("mobileV2.settings.lanTitle"));
							}}
						/>
					}
				/>
				<SettingRow
					title={<label htmlFor="v2-mlink-tailscale">{t("mobileV2.settings.tailscaleTitle")}</label>}
					hint={t("mobileV2.settings.tailscaleHint")}
					control={
						<Switch
							id="v2-mlink-tailscale"
							checked={channels.tailscale}
							onCheckedChange={(next) => {
								setChannel("tailscale", next);
								notifySaved(t("mobileV2.settings.tailscaleTitle"));
							}}
						/>
					}
				/>
				<SettingRow
					title={<label htmlFor="v2-mlink-cloudflare">{t("mobileV2.settings.cloudflareTitle")}</label>}
					hint={t("mobileV2.settings.cloudflareHint")}
					control={
						<Switch
							id="v2-mlink-cloudflare"
							checked={channels.cloudflareTunnel}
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
		</>
	);
}

/** 右侧辅助栏：通道就绪概览 + 桌面独占安全边界（5 项服务端 beforeInvoke 硬隔离细线清单）。 */
function MobileLinkSidePane() {
	const t = useT();
	const enabled = useMobileLinkPrefs((s) => s.enabled);
	const accessMode = useMobileLinkPrefs((s) => s.accessMode);
	const channels = useMobileLinkPrefs((s) => s.channels);

	const activeChannels = [
		channels.lan ? t("mobileV2.settings.sideLanShort") : null,
		channels.tailscale ? t("mobileV2.settings.sideTailscaleShort") : null,
		channels.cloudflareTunnel ? t("mobileV2.settings.sideCloudflareShort") : null,
	].filter((item): item is string => item !== null);

	return (
		<div className="v2-mlink-side">
			<section className="v2-mlink-side-sec">
				<h2 className="v2-mlink-side-label">{t("mobileV2.settings.sideStatusGroup")}</h2>
				<div className="v2-mlink-side-rows">
					<div className="v2-mlink-side-row">
						<span className="v2-mlink-side-key">{t("mobileV2.settings.sideServiceLabel")}</span>
						<StatusChip tone={enabled ? "ok" : "idle"}>
							{enabled ? t("mobileV2.settings.sideStatusReady") : t("mobileV2.settings.sideStatusOff")}
						</StatusChip>
					</div>
					<div className="v2-mlink-side-row">
						<span className="v2-mlink-side-key">{t("mobileV2.settings.sideModeLabel")}</span>
						<span className="v2-mlink-side-val">
							{accessMode === "readonly"
								? t("mobileV2.settings.modeReadonly")
								: t("mobileV2.settings.modeCollaborate")}
						</span>
					</div>
					<div className="v2-mlink-side-row">
						<span className="v2-mlink-side-key">{t("mobileV2.settings.sideChannelsLabel")}</span>
						<span className="v2-mlink-side-val">
							{activeChannels.length > 0 ? activeChannels.join(" · ") : t("mobileV2.settings.sideNoChannels")}
						</span>
					</div>
				</div>
			</section>

			<section className="v2-mlink-side-sec" data-testid="v2-mlink-desktop-only">
				<h2 className="v2-mlink-side-label">{t("mobileV2.settings.sideBoundaryGroup")}</h2>
				<p className="v2-mlink-side-hint">{t("mobileV2.settings.desktopOnlyHint")}</p>
				<ul className="v2-mlink-boundary-list">
					{DESKTOP_ONLY_KEYS.map((key) => (
						<li key={key} className="v2-mlink-boundary-item">
							<span className="v2-mlink-boundary-dot" aria-hidden="true" />
							<span>{t(key)}</span>
						</li>
					))}
				</ul>
				<p className="v2-mlink-side-meta">{t("mobileV2.settings.sideBoundaryMeta")}</p>
			</section>
		</div>
	);
}

/** 桌面端「手机互联」整页工作台（左侧栏「日程」下方一级入口），复用 WorkbenchShell 与 V2 单栏 820px 骨架。 */
export function MobileLinkView() {
	const t = useT();
	const enabled = useMobileLinkPrefs((s) => s.enabled);
	const setEnabled = useMobileLinkPrefs((s) => s.setEnabled);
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
		<WorkbenchShell
			testId="v2-mobile-link"
			side={<MobileLinkSidePane />}
			sideHeader={<span className="v2-mlink-side-head-title">{t("mobileV2.settings.sideTitle")}</span>}
			sideLabel={t("mobileV2.settings.sideTitle")}
			defaultSideOpen
		>
			<div className="v2-cap-view" data-testid="v2-settings-mobile">
				<div className="v2-cap-col v2-mlink-col">
					<header className="v2-cap-head">
						<div>
							<h1 className="v2-cap-h1">{t("mobileV2.settings.title")}</h1>
							<p className="v2-cap-sub">{t("mobileV2.settings.description")}</p>
						</div>
						<div className="v2-cap-head-actions">
							<button
								type="button"
								className="v2-cap-btn"
								data-testid="v2-mlink-refresh-otp"
								onClick={refreshOtp}
							>
								{t("mobileV2.settings.refreshOtp")}
							</button>
							<button
								type="button"
								className="v2-cap-btn is-primary"
								data-testid="v2-mlink-preview-mobile"
								onClick={toggleMobilePreview}
							>
								{forcedPreview
									? t("mobileV2.settings.exitPreviewMobile")
									: t("mobileV2.settings.previewMobile")}
							</button>
						</div>
					</header>

					<GroupLabel>{t("mobileV2.settings.pairingGroup")}</GroupLabel>
					<Rows>
						<SettingRow
							title={<label htmlFor="v2-mlink-enable">{t("mobileV2.settings.enableTitle")}</label>}
							hint={t("mobileV2.settings.enableHint")}
							control={
								<Switch
									id="v2-mlink-enable"
									checked={enabled}
									onCheckedChange={(next) => {
										setEnabled(next);
										notifySaved(t("mobileV2.settings.enableTitle"));
									}}
								/>
							}
						/>
					</Rows>
					<PairingStrip otp={otp} secondsLeft={secondsLeft} />
					<ChannelsSection />
					<GateSection />
					<GroupLabel>{t("mobileV2.settings.devicesGroup")}</GroupLabel>
					<p className="v2-mlink-devices-empty" data-testid="v2-mlink-devices-empty">
						{t("mobileV2.settings.devicesEmpty")}
					</p>
				</div>
			</div>
		</WorkbenchShell>
	);
}

/** 兼容导出，主入口请使用 MobileLinkView。 */
export { MobileLinkView as MobileLinkTab };
