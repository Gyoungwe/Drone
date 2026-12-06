import type { MobileAccessMode, MobileLinkChannels, MobileLinkUrls, MobilePairedDevice } from "@drone/shared";
import { useMemo } from "react";
import { encode as encodeQr } from "uqr";
import { useT } from "../../i18n";
import { shareMobileContent } from "../../mobile-bridge/native-actions";
import { pushToast } from "../../stores/toasts";
import { formatPairingOtp } from "./mobile-link-prefs";
import { StatusChip } from "./parts";

const DESKTOP_ONLY_KEYS = [
	"mobileV2.settings.isolatedApiKeys",
	"mobileV2.settings.isolatedExtensions",
	"mobileV2.settings.isolatedCustomBots",
	"mobileV2.settings.isolatedSshHosts",
	"mobileV2.settings.isolatedFullAccess",
] as const;

/** 使用 uqr 渲染真实可扫码 SVG 二维码（零 dangerouslySetInnerHTML，语义 Token 适配明暗主题）。 */
export function RealQrSvg({ value, label }: { value: string; label: string }) {
	const qr = useMemo(() => encodeQr(value, { ecc: "M", border: 2 }), [value]);
	const size = qr.size;
	const cells: Array<{ x: number; y: number }> = [];
	for (let y = 0; y < size; y += 1) {
		const row = qr.data[y];
		if (!row) continue;
		for (let x = 0; x < size; x += 1) {
			if (row[x]) cells.push({ x, y });
		}
	}
	return (
		<svg
			width="124"
			height="124"
			viewBox={`0 0 ${size} ${size}`}
			role="img"
			aria-label={label}
			className="v2-mlink-qr-svg"
			data-testid="v2-mlink-qr-svg"
		>
			<rect width={size} height={size} fill="var(--color-surface)" />
			{cells.map((cell) => (
				<rect
					key={`${cell.x}-${cell.y}`}
					x={cell.x}
					y={cell.y}
					width="1"
					height="1"
					fill="var(--color-ink)"
				/>
			))}
		</svg>
	);
}

async function copyText(text: string, copiedLabel: string, fallbackShareUrl?: string): Promise<void> {
	try {
		if (navigator.clipboard?.writeText) {
			await navigator.clipboard.writeText(text);
			pushToast("info", "settings.v2.saved", copiedLabel);
			return;
		}
	} catch {
		// Fall through to native share
	}
	if (fallbackShareUrl) {
		await shareMobileContent({ title: "Drone Mobile Link", url: fallbackShareUrl });
	}
}

function formatCountdown(secondsLeft: number): string {
	if (secondsLeft < 60) return `${secondsLeft}s`;
	const mins = Math.floor(secondsLeft / 60);
	const secs = String(secondsLeft % 60).padStart(2, "0");
	return `${mins}:${secs}`;
}

export function PairingStrip({
	enabled,
	otp,
	pairUrl,
	secondsLeft,
	urls,
}: {
	enabled: boolean;
	otp: string;
	pairUrl: string;
	secondsLeft: number;
	urls: MobileLinkUrls | null;
}) {
	const t = useT();
	const formattedOtp = formatPairingOtp(otp);
	const endpointItems = [
		...(urls?.tunnel ?? []).map((url) => ({ tag: t("mobileV2.settings.endpointTunnel"), url })),
		...(urls?.lan ?? []).map((url) => ({ tag: t("mobileV2.settings.endpointLan"), url })),
		...(urls?.loopback ? [{ tag: t("mobileV2.settings.endpointLoopback"), url: urls.loopback }] : []),
	];
	return (
		<div className={`v2-mlink-pair-strip${enabled ? "" : " is-dim"}`} data-testid="v2-mlink-pair-card">
			<RealQrSvg value={pairUrl || otp} label={t("mobileV2.settings.qrLabel")} />
			<div className="v2-mlink-pair-info">
				<div className="v2-mlink-otp-row">
					<span className="v2-mlink-otp-label">{t("mobileV2.settings.qrCodeLabel")}</span>
					<code className="v2-mlink-otp-code" data-testid="v2-mlink-otp-code">
						{formattedOtp}
					</code>
					<button
						type="button"
						className="v2-mlink-copy-btn"
						data-testid="v2-mlink-copy-otp"
						onClick={() => void copyText(otp, t("mobileV2.settings.copiedOtp"))}
					>
						{t("mobileV2.settings.copyOtp")}
					</button>
					<StatusChip tone={secondsLeft > 0 ? (enabled ? "ok" : "idle") : "warn"}>
						{secondsLeft > 0
							? t("mobileV2.settings.qrCountdown", { time: formatCountdown(secondsLeft) })
							: t("mobileV2.settings.qrExpired")}
					</StatusChip>
				</div>
				<p className="v2-mlink-note">{t("mobileV2.settings.gatewayHonestNote")}</p>
				{endpointItems.length > 0 && (
					<div className="v2-mlink-endpoints" data-testid="v2-mlink-endpoints">
						{endpointItems.map((item) => (
							<div key={item.url} className="v2-mlink-endpoint-row">
								<span className="v2-mlink-endpoint-tag">{item.tag}</span>
								<code className="v2-mlink-endpoint-url">{item.url}</code>
								<button
									type="button"
									className="v2-mlink-copy-btn"
									onClick={() => void copyText(item.url, t("mobileV2.settings.copiedLink"), item.url)}
								>
									{t("mobileV2.settings.copyLink")}
								</button>
							</div>
						))}
					</div>
				)}
			</div>
		</div>
	);
}

export function PairedDevicesList({
	devices,
	onRevoke,
}: {
	devices: MobilePairedDevice[];
	onRevoke: (deviceId: string) => void;
}) {
	const t = useT();
	if (devices.length === 0) {
		return (
			<p className="v2-mlink-devices-empty" data-testid="v2-mlink-devices-empty">
				{t("mobileV2.settings.devicesEmpty")}
			</p>
		);
	}
	return (
		<ul className="v2-mlink-devices-list" data-testid="v2-mlink-devices-list">
			{devices.map((device) => (
				<li key={device.id} className="v2-mlink-device-row" data-testid="v2-mlink-device-row">
					<div className="v2-mlink-device-meta">
						<div className="v2-mlink-device-title">
							<span>{device.name}</span>
							<StatusChip tone={device.connected ? "ok" : "idle"}>
								{device.connected
									? t("mobileV2.settings.deviceOnline")
									: t("mobileV2.settings.deviceOffline")}
							</StatusChip>
						</div>
						<span className="v2-mlink-device-sub">
							{device.platform} ·{" "}
							{t("mobileV2.settings.devicePairedAt", {
								date: new Date(device.pairedAt).toLocaleDateString(),
							})}{" "}
							·{" "}
							{t("mobileV2.settings.deviceLastSeen", {
								time: new Date(device.lastSeenAt).toLocaleTimeString(),
							})}
						</span>
					</div>
					<button
						type="button"
						className="v2-mlink-copy-btn"
						data-testid="v2-mlink-revoke-device"
						onClick={() => onRevoke(device.id)}
					>
						{t("mobileV2.settings.revokeDevice")}
					</button>
				</li>
			))}
		</ul>
	);
}

/** 右侧辅助栏：真实网关监听状态 + 通道就绪概览 + 桌面独占安全边界。 */
export function MobileLinkSidePane({
	enabled,
	listening,
	port,
	accessMode,
	channels,
}: {
	enabled: boolean;
	listening: boolean;
	port: number | null;
	accessMode: MobileAccessMode;
	channels: MobileLinkChannels;
}) {
	const t = useT();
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
							{listening && port
								? t("mobileV2.settings.gatewayListening", { port })
								: enabled
									? t("mobileV2.settings.sideStatusReady")
									: t("mobileV2.settings.sideStatusOff")}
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
