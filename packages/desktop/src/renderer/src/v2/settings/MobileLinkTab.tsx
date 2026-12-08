import type { MobileLinkPrefsPatch, MobileLinkState } from "@drone/shared";
import { useEffect, useState } from "react";
import { useT } from "../../i18n";
import { useSettingsStore } from "../../stores/settings";
import { pushToast } from "../../stores/toasts";
import { useMobileNavStore } from "../mobile/use-mobile-layout";
import { Segmented, Switch, V2Button } from "../primitives";
import { WorkbenchShell } from "../shell/WorkbenchShell";
import { MobileLinkSidePane, PairedDevicesList, PairingStrip } from "./MobileLinkSections";
import {
	generatePairingOtp,
	type MobileAccessMode,
	type MobileLinkChannels,
	useMobileLinkPrefs,
} from "./mobile-link-prefs";
import { GroupLabel, Rows, SettingRow } from "./parts";
import "./settings.css";
import "../skills/skills.css";
import "./mobile-link.css";

const OTP_TTL_SECONDS = 300;
const notifySaved = (detail: string) => pushToast("info", "settings.v2.saved", detail);

function computeSecondsLeft(expiresAt: number | null, fallback: number): number {
	if (expiresAt === null) return fallback;
	return Math.max(0, Math.ceil((expiresAt - Date.now()) / 1000));
}

function ChannelsSection({
	channels,
	disabled,
	onToggle,
}: {
	channels: MobileLinkChannels;
	disabled: boolean;
	onToggle: (key: keyof MobileLinkChannels, value: boolean, label: string) => void;
}) {
	const t = useT();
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
							disabled={disabled}
							onCheckedChange={(next) => onToggle("lan", next, t("mobileV2.settings.lanTitle"))}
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
							disabled={disabled}
							onCheckedChange={(next) => onToggle("tailscale", next, t("mobileV2.settings.tailscaleTitle"))}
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
							disabled={disabled}
							onCheckedChange={(next) =>
								onToggle("cloudflareTunnel", next, t("mobileV2.settings.cloudflareTitle"))
							}
						/>
					}
				/>
			</Rows>
		</>
	);
}

function GateSection({
	accessMode,
	onChange,
}: {
	accessMode: MobileAccessMode;
	onChange: (next: MobileAccessMode, label: string) => void;
}) {
	const t = useT();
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
							onChange={(next) =>
								onChange(
									next,
									next === "readonly"
										? t("mobileV2.settings.modeReadonly")
										: t("mobileV2.settings.modeCollaborate"),
								)
							}
						/>
					}
				/>
			</Rows>
		</>
	);
}

function useHostMobileLinkState(): [
	MobileLinkState | null,
	React.Dispatch<React.SetStateAction<MobileLinkState | null>>,
	number,
	React.Dispatch<React.SetStateAction<number>>,
] {
	const [hostState, setHostState] = useState<MobileLinkState | null>(null);
	const [fallbackSeconds, setFallbackSeconds] = useState(OTP_TTL_SECONDS);
	const [, setTick] = useState(0);

	useEffect(() => {
		const api = typeof window !== "undefined" ? window.pi?.mobileLink : undefined;
		if (!api) return;
		let active = true;
		void api
			.getState()
			.then((s) => active && setHostState(s))
			.catch(() => undefined);
		const unsubscribe = api.onChanged((next) => active && setHostState(next));
		return () => {
			active = false;
			unsubscribe();
		};
	}, []);

	useEffect(() => {
		const timer = setInterval(() => {
			if (hostState) setTick((v) => v + 1);
			else setFallbackSeconds((prev) => (prev > 0 ? prev - 1 : 0));
		}, 1000);
		return () => clearInterval(timer);
	}, [hostState]);

	return [hostState, setHostState, fallbackSeconds, setFallbackSeconds];
}

function useMobileLinkController() {
	const t = useT();
	const localEnabled = useMobileLinkPrefs((s) => s.enabled);
	const localAccessMode = useMobileLinkPrefs((s) => s.accessMode);
	const localChannels = useMobileLinkPrefs((s) => s.channels);
	const [hostState, setHostState, fallbackSeconds, setFallbackSeconds] = useHostMobileLinkState();
	const [fallbackOtp, setFallbackOtp] = useState(() => generatePairingOtp());

	const applyPrefs = (patch: MobileLinkPrefsPatch, label: string) => {
		const prefs = useMobileLinkPrefs.getState();
		if (patch.enabled !== undefined) prefs.setEnabled(patch.enabled);
		if (patch.accessMode !== undefined) prefs.setAccessMode(patch.accessMode);
		if (patch.channels) {
			for (const [k, v] of Object.entries(patch.channels) as [keyof MobileLinkChannels, boolean][]) {
				prefs.setChannel(k, v);
			}
		}
		const api = typeof window !== "undefined" ? window.pi?.mobileLink : undefined;
		if (api)
			void api
				.setPrefs(patch)
				.then(setHostState)
				.catch(() => undefined);
		notifySaved(label);
	};

	const refreshOtp = () => {
		const api = typeof window !== "undefined" ? window.pi?.mobileLink : undefined;
		if (api) {
			void api
				.refreshOtp()
				.then(setHostState)
				.catch(() => undefined);
			return;
		}
		setFallbackOtp(generatePairingOtp());
		setFallbackSeconds(OTP_TTL_SECONDS);
	};

	const revokeDevice = (deviceId: string) => {
		const api = typeof window !== "undefined" ? window.pi?.mobileLink : undefined;
		if (!api) return;
		void api
			.revokeDevice(deviceId)
			.then((next) => {
				setHostState(next);
				notifySaved(t("mobileV2.settings.revokedDevice"));
			})
			.catch(() => undefined);
	};

	return {
		hostState,
		enabled: hostState ? hostState.enabled : localEnabled,
		accessMode: hostState ? hostState.accessMode : localAccessMode,
		channels: hostState ? hostState.channels : localChannels,
		otp: hostState ? hostState.pairing.otp : fallbackOtp,
		pairUrl: hostState ? hostState.pairing.pairUrl : "",
		secondsLeft: computeSecondsLeft(hostState?.pairing.expiresAt ?? null, fallbackSeconds),
		applyPrefs,
		refreshOtp,
		revokeDevice,
	};
}

function MobileLinkHeader({
	enabled,
	forcedPreview,
	onRefreshOtp,
	onTogglePreview,
}: {
	enabled: boolean;
	forcedPreview: boolean;
	onRefreshOtp: () => void;
	onTogglePreview: () => void;
}) {
	const t = useT();
	return (
		<header className="v2-cap-head">
			<div>
				<h1 className="v2-cap-h1">{t("mobileV2.settings.title")}</h1>
				<p className="v2-cap-sub">{t("mobileV2.settings.description")}</p>
			</div>
			<div className="v2-cap-head-actions">
				<V2Button size="sm" disabled={!enabled} data-testid="v2-mlink-refresh-otp" onClick={onRefreshOtp}>
					{t("mobileV2.settings.refreshOtp")}
				</V2Button>
				<V2Button variant="primary" size="sm" data-testid="v2-mlink-preview-mobile" onClick={onTogglePreview}>
					{forcedPreview ? t("mobileV2.settings.exitPreviewMobile") : t("mobileV2.settings.previewMobile")}
				</V2Button>
			</div>
		</header>
	);
}

/** 桌面端「手机互联」整页工作台：接入真实 window.pi.mobileLink 网关、uqr 二维码与设备吊销。 */
export function MobileLinkView() {
	const t = useT();
	const forcedPreview = useMobileNavStore((s) => s.forcedPreview);
	const setForcedPreview = useMobileNavStore((s) => s.setForcedPreview);
	const ctrl = useMobileLinkController();

	const toggleMobilePreview = () => {
		const next = !forcedPreview;
		setForcedPreview(next);
		if (next) useSettingsStore.getState().setOpen(false);
	};

	return (
		<WorkbenchShell
			testId="v2-mobile-link"
			side={
				<MobileLinkSidePane
					enabled={ctrl.enabled}
					listening={ctrl.hostState?.listening ?? false}
					port={ctrl.hostState?.port ?? null}
					accessMode={ctrl.accessMode}
					channels={ctrl.channels}
				/>
			}
			sideHeader={<span className="v2-mlink-side-head-title">{t("mobileV2.settings.sideTitle")}</span>}
			sideLabel={t("mobileV2.settings.sideTitle")}
			defaultSideOpen
		>
			<div className="v2-cap-view" data-testid="v2-settings-mobile">
				<div className="v2-cap-col v2-mlink-col">
					<MobileLinkHeader
						enabled={ctrl.enabled}
						forcedPreview={forcedPreview}
						onRefreshOtp={ctrl.refreshOtp}
						onTogglePreview={toggleMobilePreview}
					/>
					<GroupLabel>{t("mobileV2.settings.pairingGroup")}</GroupLabel>
					<Rows>
						<SettingRow
							title={<label htmlFor="v2-mlink-enable">{t("mobileV2.settings.enableTitle")}</label>}
							hint={t("mobileV2.settings.enableHint")}
							control={
								<Switch
									id="v2-mlink-enable"
									checked={ctrl.enabled}
									onCheckedChange={(next) =>
										ctrl.applyPrefs({ enabled: next }, t("mobileV2.settings.enableTitle"))
									}
								/>
							}
						/>
					</Rows>
					{!ctrl.enabled && (
						<p className="v2-mlink-off-hint" role="status" data-testid="v2-mlink-off-hint">
							{t("mobileV2.settings.enableRequiredHint")}
						</p>
					)}
					<div
						className={ctrl.enabled ? undefined : "v2-mlink-disabled-block"}
						inert={!ctrl.enabled}
						aria-disabled={!ctrl.enabled}
						data-testid="v2-mlink-pairing-guard"
					>
						<PairingStrip
							enabled={ctrl.enabled}
							otp={ctrl.otp}
							pairUrl={ctrl.pairUrl}
							secondsLeft={ctrl.secondsLeft}
							urls={ctrl.hostState?.urls ?? null}
						/>
					</div>
					<ChannelsSection
						channels={ctrl.channels}
						disabled={!ctrl.enabled}
						onToggle={(key, value, label) => ctrl.applyPrefs({ channels: { [key]: value } }, label)}
					/>
					<GateSection
						accessMode={ctrl.accessMode}
						onChange={(next, label) => ctrl.applyPrefs({ accessMode: next }, label)}
					/>
					<GroupLabel>{t("mobileV2.settings.devicesGroup")}</GroupLabel>
					<PairedDevicesList devices={ctrl.hostState?.devices ?? []} onRevoke={ctrl.revokeDevice} />
				</div>
			</div>
		</WorkbenchShell>
	);
}

/** 兼容导出，主入口请使用 MobileLinkView。 */
export { MobileLinkView as MobileLinkTab };
