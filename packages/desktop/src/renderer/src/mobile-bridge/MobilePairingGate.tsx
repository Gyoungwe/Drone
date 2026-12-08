import { App as CapacitorApp } from "@capacitor/app";
import { Capacitor } from "@capacitor/core";
import { type FormEvent, useCallback, useEffect, useRef, useState } from "react";
import { useT } from "../i18n";
import { InlineBanner, StatusChip, V2Button } from "../v2/primitives";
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
	parsePairingDeepLink,
	parsePairingInput,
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
	const t = useT();
	return (
		<div className="v2-mpair-reconnect" data-testid="v2-mobile-remembered-card">
			<div className="v2-mpair-reconnect-head">
				<StatusChip tone="ok">{t("mobileV2.pairing.rememberedBadge")}</StatusChip>
				<strong className="v2-mpair-reconnect-name">{props.saved.deviceName}</strong>
				<code className="v2-mpair-reconnect-origin">
					{defaultGatewayOrigin() || props.saved.gatewayOrigin}
				</code>
			</div>
			<p className="v2-mpair-reconnect-hint">
				{props.statusText ?? t("mobileV2.pairing.waitingDesktopHint")}
			</p>
			<div className="v2-mpair-reconnect-actions">
				<V2Button
					variant="primary"
					size="touch"
					disabled={props.busy}
					data-testid="v2-mobile-reconnect-now"
					onClick={props.onReconnect}
				>
					{props.busy ? t("mobileV2.pairing.reconnecting") : t("mobileV2.pairing.reconnectNow")}
				</V2Button>
				<V2Button
					variant="secondary"
					size="touch"
					disabled={props.busy}
					data-testid="v2-mobile-switch-pairing"
					onClick={props.onSwitchPairing}
				>
					{t("mobileV2.pairing.switchDesktop")}
				</V2Button>
			</div>
		</div>
	);
}

function QrOnlyGuidanceCard(props: {
	busy: boolean;
	statusText: string | null;
	onManualPair: (originInput: string, otpInput: string) => void;
}) {
	const t = useT();
	const [originInput, setOriginInput] = useState("");
	const [otpInput, setOtpInput] = useState("");

	const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
		event.preventDefault();
		props.onManualPair(originInput, otpInput);
	};

	return (
		<div className="v2-mpair-reconnect" data-testid="v2-mobile-qr-only-card">
			<p className="v2-mpair-reconnect-hint">
				{props.busy ? t("mobileV2.pairing.connectingDesktop") : t("mobileV2.settings.gatewayHonestNote")}
			</p>
			{props.statusText && (
				<InlineBanner tone="warn" testId="v2-mobile-pairing-status">
					{props.statusText}
				</InlineBanner>
			)}
			<form className="v2-mpair-form" onSubmit={handleSubmit}>
				<p className="v2-mpair-form-title">{t("mobileV2.pairing.manualTitle")}</p>
				<label className="v2-mpair-field">
					<span>{t("mobileV2.pairing.manualOriginLabel")}</span>
					<input
						type="text"
						className="v2-mpair-input"
						data-testid="v2-mobile-pair-origin"
						placeholder={t("mobileV2.pairing.manualOriginPlaceholder")}
						value={originInput}
						disabled={props.busy}
						autoCapitalize="none"
						autoCorrect="off"
						spellCheck={false}
						onChange={(e) => setOriginInput(e.target.value)}
					/>
				</label>
				<label className="v2-mpair-field">
					<span>{t("mobileV2.pairing.manualOtpLabel")}</span>
					<input
						type="text"
						inputMode="numeric"
						autoComplete="one-time-code"
						className="v2-mpair-input"
						data-testid="v2-mobile-pair-otp"
						placeholder={t("mobileV2.pairing.manualOtpPlaceholder")}
						value={otpInput}
						disabled={props.busy}
						onChange={(e) => setOtpInput(e.target.value)}
					/>
				</label>
				<V2Button
					type="submit"
					variant="primary"
					size="touch"
					disabled={props.busy || !originInput.trim()}
					data-testid="v2-mobile-pair-submit"
				>
					{props.busy ? t("mobileV2.pairing.connectingDesktop") : t("mobileV2.pairing.manualSubmit")}
				</V2Button>
			</form>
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
	if (Capacitor.isNativePlatform()) {
		const launch = await CapacitorApp.getLaunchUrl().catch(() => null);
		const parsed = launch?.url ? parsePairingDeepLink(launch.url) : null;
		if (parsed) {
			await completePairing(parsed.origin, parsed.otp, detectMobileClientInfo().deviceName, true);
			return true;
		}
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
	t: ReturnType<typeof useT>,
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
						setStatusText(t("mobileV2.pairing.deviceRevoked"));
						return "revoked";
					}
				}
			}
			setRememberedOffline(saved);
			setStatusText(t("mobileV2.pairing.offlineRemembered"));
			return "offline";
		},
		[onPaired, setRememberedOffline, setStatusText, t],
	);

	useEffect(() => {
		if (bootstrappedRef.current) return;
		bootstrappedRef.current = true;
		void bootstrapMobilePairing(completePairing, attemptSavedReconnect).then((connected) => {
			if (!connected) setBusy(false);
		});
	}, [attemptSavedReconnect, completePairing, setBusy]);

	useEffect(() => {
		if (!Capacitor.isNativePlatform()) return;
		let disposed = false;
		let removeListener: (() => void) | undefined;
		void CapacitorApp.addListener("appUrlOpen", ({ url }) => {
			const parsed = parsePairingDeepLink(url);
			if (parsed) void completePairing(parsed.origin, parsed.otp, detectMobileClientInfo().deviceName, true);
		})
			.then((handle) => {
				if (disposed) {
					void handle.remove();
					return;
				}
				removeListener = () => {
					void handle.remove();
				};
			})
			.catch(() => undefined);
		return () => {
			disposed = true;
			removeListener?.();
		};
	}, [completePairing]);

	return { attemptSavedReconnect, completePairing };
}

/** 移动端无 window.pi 时的配对门禁：支持扫码直连、Deep Link、手动地址/配对码接入与已记住设备自动重连。 */
export function MobilePairingGate({ initialNotice, onPaired }: MobilePairingGateProps) {
	const t = useT();
	const [rememberedOffline, setRememberedOffline] = useState<MobileCredentials | null>(null);
	const [busy, setBusy] = useState(true);
	const [statusText, setStatusText] = useState<string | null>(initialNotice ?? null);

	const { attemptSavedReconnect, completePairing } = useMobilePairingBootstrap(
		onPaired,
		setBusy,
		setStatusText,
		setRememberedOffline,
		t,
	);

	const handleReconnectNow = () => {
		if (!rememberedOffline) return;
		setBusy(true);
		setStatusText(t("mobileV2.pairing.reconnectingDesktop"));
		void attemptSavedReconnect(rememberedOffline).then((outcome) => {
			if (outcome !== "connected") setBusy(false);
		});
	};

	const handleSwitchPairing = () => {
		void clearMobileCredentials().finally(() => {
			setRememberedOffline(null);
			setStatusText(null);
		});
	};

	const handleManualPair = (originInput: string, otpInput: string) => {
		const parsed = parsePairingInput(originInput, otpInput);
		if (!parsed) {
			setStatusText(t("mobileV2.pairing.manualInvalidInput"));
			return;
		}
		void completePairing(parsed.origin, parsed.otp, detectMobileClientInfo().deviceName, true);
	};

	return (
		<main className="v2-mpair-page" data-testid="v2-mobile-pairing-gate">
			<section className="v2-mpair-card" aria-label="Drone Mobile Pairing">
				<header className="v2-mpair-head">
					<p className="v2-mpair-kicker">{t("mobileV2.settings.title")}</p>
					<h1 className="v2-mpair-title">{t("mobileV2.topBar.defaultTitle")}</h1>
					<p className="v2-mpair-sub">{t("mobileV2.settings.gatewayHonestNote")}</p>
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
					<QrOnlyGuidanceCard busy={busy} statusText={statusText} onManualPair={handleManualPair} />
				)}
			</section>
		</main>
	);
}
