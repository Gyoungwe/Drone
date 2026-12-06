import { useCallback, useEffect, useRef, useState } from "react";
import {
	clearMobileCredentials,
	detectMobileClientInfo,
	loadMobileCredentials,
	type MobileCredentials,
	saveMobileCredentials,
} from "./device-credentials";
import {
	buildCandidateOrigins,
	consumePairOtpFromUrl,
	defaultGatewayOrigin,
	exchangeOtpForCredentials,
	probeCookieSession,
} from "./mobile-pairing-client";
import { isMobileAuthError } from "./ws-ipc-transport";
import "./mobile-pairing.css";

interface MobilePairingGateProps {
	initialNotice?: string | null;
	onPaired: (credentials: MobileCredentials) => Promise<void>;
}

function RememberedReconnectCard(props: {
	saved: MobileCredentials;
	busy: boolean;
	statusText: string | null;
	onReconnect: () => void;
	onSwitchPairing: () => void;
}) {
	return (
		<div className="v2-mpair-reconnect" data-testid="v2-mobile-remembered-card">
			<div className="v2-mpair-reconnect-head">
				<span className="v2-mpair-badge">已记住此设备</span>
				<strong className="v2-mpair-reconnect-name">{props.saved.deviceName}</strong>
				<code className="v2-mpair-reconnect-origin">
					{defaultGatewayOrigin() || props.saved.gatewayOrigin}
				</code>
			</div>
			<p className="v2-mpair-reconnect-hint">
				{props.statusText ?? "正在等待桌面端响应（桌面端重启或切换 Wi-Fi 时无需重新配对）。"}
			</p>
			<div className="v2-mpair-reconnect-actions">
				<button
					type="button"
					className="v2-mpair-submit"
					disabled={props.busy}
					data-testid="v2-mobile-reconnect-now"
					onClick={props.onReconnect}
				>
					{props.busy ? "正在重连…" : "立即重连"}
				</button>
				<button
					type="button"
					className="v2-mpair-secondary"
					disabled={props.busy}
					data-testid="v2-mobile-switch-pairing"
					onClick={props.onSwitchPairing}
				>
					重新扫码 / 切换桌面
				</button>
			</div>
		</div>
	);
}

function QrOnlyGuidanceCard(props: { busy: boolean; statusText: string | null }) {
	return (
		<div className="v2-mpair-reconnect" data-testid="v2-mobile-qr-only-card">
			<p className="v2-mpair-reconnect-hint">
				{props.busy
					? "正在连接桌面端…"
					: "请用手机相机扫描桌面端「手机互联」页面的二维码完成配对；配对成功后下次打开将自动免密重连。"}
			</p>
			{props.statusText && (
				<p className="v2-mpair-alert" role="alert" data-testid="v2-mobile-pairing-status">
					{props.statusText}
				</p>
			)}
		</div>
	);
}

async function bootstrapMobilePairing(
	completePairing: (origin: string, code: string, name: string, remember: boolean) => Promise<void>,
	attemptSavedReconnect: (saved: MobileCredentials) => Promise<"connected" | "revoked" | "offline">,
): Promise<boolean> {
	const urlOtp = consumePairOtpFromUrl();
	const origin = defaultGatewayOrigin();
	if (urlOtp && origin) {
		await completePairing(origin, urlOtp, detectMobileClientInfo().deviceName, true);
		return true;
	}
	const saved = await loadMobileCredentials();
	if (saved) return (await attemptSavedReconnect(saved)) === "connected";
	if (origin) {
		const cookieCreds = await probeCookieSession(origin);
		if (cookieCreds) return (await attemptSavedReconnect(cookieCreds)) === "connected";
	}
	return false;
}

function useMobilePairingBootstrap(
	onPaired: MobilePairingGateProps["onPaired"],
	setBusy: (value: boolean) => void,
	setStatusText: (value: string | null) => void,
	setRememberedOffline: (value: MobileCredentials | null) => void,
) {
	const bootstrappedRef = useRef(false);

	const completePairing = useCallback(
		async (origin: string, code: string, name: string, remember: boolean) => {
			setBusy(true);
			setStatusText(null);
			try {
				const creds = await exchangeOtpForCredentials(origin, code, name, remember);
				await saveMobileCredentials(creds, remember);
				setRememberedOffline(null);
				await onPaired(creds);
			} catch (error) {
				setStatusText(error instanceof Error ? error.message : String(error));
				setBusy(false);
			}
		},
		[onPaired, setBusy, setRememberedOffline, setStatusText],
	);

	const attemptSavedReconnect = useCallback(
		async (saved: MobileCredentials): Promise<"connected" | "revoked" | "offline"> => {
			for (const origin of buildCandidateOrigins(saved.gatewayOrigin)) {
				try {
					const candidate: MobileCredentials = { ...saved, gatewayOrigin: origin };
					await onPaired(candidate);
					if (origin !== saved.gatewayOrigin && saved.deviceToken) {
						await saveMobileCredentials(candidate, saved.remembered !== false);
					}
					return "connected";
				} catch (error) {
					if (isMobileAuthError(error)) {
						await clearMobileCredentials();
						setRememberedOffline(null);
						setStatusText(
							"该设备已被桌面端移除，请重新扫码配对 / Device removed on desktop, please scan QR again",
						);
						return "revoked";
					}
				}
			}
			setRememberedOffline(saved);
			setStatusText("已记住设备 · 暂时无法连接桌面端，待桌面启动后点击重连即可，无需重新配对");
			return "offline";
		},
		[onPaired, setRememberedOffline, setStatusText],
	);

	useEffect(() => {
		if (bootstrappedRef.current) return;
		bootstrappedRef.current = true;
		void bootstrapMobilePairing(completePairing, attemptSavedReconnect).then((connected) => {
			if (!connected) setBusy(false);
		});
	}, [attemptSavedReconnect, completePairing, setBusy]);

	return { attemptSavedReconnect };
}

/** 移动端无 window.pi 时的配对门禁：仅保留扫码直连与已记住设备自动重连，网络波动不误删已记住凭据。 */
export function MobilePairingGate({ initialNotice, onPaired }: MobilePairingGateProps) {
	const [rememberedOffline, setRememberedOffline] = useState<MobileCredentials | null>(null);
	const [busy, setBusy] = useState(true);
	const [statusText, setStatusText] = useState<string | null>(initialNotice ?? null);

	const { attemptSavedReconnect } = useMobilePairingBootstrap(
		onPaired,
		setBusy,
		setStatusText,
		setRememberedOffline,
	);

	const handleReconnectNow = () => {
		if (!rememberedOffline) return;
		setBusy(true);
		setStatusText("正在重新连接桌面端…");
		void attemptSavedReconnect(rememberedOffline).then((outcome) => {
			if (outcome !== "connected") setBusy(false);
		});
	};

	const handleSwitchPairing = () => {
		setRememberedOffline(null);
		setStatusText(null);
	};

	return (
		<main className="v2-mpair-page" data-testid="v2-mobile-pairing-gate">
			<section className="v2-mpair-card" aria-label="Drone Mobile Pairing">
				<header className="v2-mpair-head">
					<p className="v2-mpair-kicker">Drone Mobile Link</p>
					<h1 className="v2-mpair-title">连接桌面研究台</h1>
					<p className="v2-mpair-sub">
						使用手机扫描桌面端「手机互联」二维码即可配对；已配对设备下次打开自动重连。
					</p>
				</header>
				{rememberedOffline ? (
					<RememberedReconnectCard
						saved={rememberedOffline}
						busy={busy}
						statusText={statusText}
						onReconnect={handleReconnectNow}
						onSwitchPairing={handleSwitchPairing}
					/>
				) : (
					<QrOnlyGuidanceCard busy={busy} statusText={statusText} />
				)}
			</section>
		</main>
	);
}
