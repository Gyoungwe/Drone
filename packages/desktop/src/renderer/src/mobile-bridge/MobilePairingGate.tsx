import { useCallback, useEffect, useId, useRef, useState } from "react";
import {
	clearMobileCredentials,
	detectMobileClientInfo,
	loadMobileCredentials,
	type MobileCredentials,
	saveMobileCredentials,
} from "./device-credentials";
import { isMobileAuthError } from "./ws-ipc-transport";
import "./mobile-pairing.css";

interface MobilePairingGateProps {
	initialNotice?: string | null;
	onPaired: (credentials: MobileCredentials) => Promise<void>;
}

function defaultGatewayOrigin(): string {
	if (typeof window === "undefined") return "";
	const { protocol, origin } = window.location;
	return protocol === "http:" || protocol === "https:" ? origin : "";
}

function normalizeOrigin(raw: string): string {
	const trimmed = raw.trim().replace(/\/+$/, "");
	if (!trimmed) return "";
	return /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
}

async function exchangeOtpForCredentials(
	gatewayOrigin: string,
	otp: string,
	deviceName: string,
	remember: boolean,
): Promise<MobileCredentials> {
	const { platform } = detectMobileClientInfo();
	const response = await fetch(`${gatewayOrigin}/mobile/pair`, {
		method: "POST",
		credentials: "same-origin",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			otp: otp.trim(),
			deviceName: deviceName.trim(),
			platform,
			remember,
		}),
	});
	const body = (await response.json().catch(() => ({}))) as { deviceToken?: string; error?: string };
	if (!response.ok || typeof body.deviceToken !== "string") {
		if (response.status === 429) throw new Error("配对尝试过于频繁，请 1 分钟后再试 / Too many attempts");
		throw new Error(
			body.error === "invalid_or_expired_otp"
				? "配对码无效或已过期 / Invalid or expired code"
				: "配对失败 / Pairing failed",
		);
	}
	return {
		gatewayOrigin,
		deviceToken: body.deviceToken,
		deviceName: deviceName.trim() || "Mobile Device",
		remembered: remember,
	};
}

async function probeCookieSession(origin: string): Promise<MobileCredentials | null> {
	try {
		const res = await fetch(`${origin}/mobile/session`, { method: "GET", credentials: "same-origin" });
		if (!res.ok) return null;
		const body = (await res.json().catch(() => null)) as { ok?: boolean; deviceName?: string } | null;
		if (!body?.ok) return null;
		return {
			gatewayOrigin: origin,
			deviceToken: "",
			deviceName: body.deviceName || detectMobileClientInfo().deviceName,
			remembered: true,
		};
	} catch {
		return null;
	}
}

function consumePairOtpFromUrl(): string | null {
	const params = new URLSearchParams(window.location.search);
	const urlOtp = params.get("pair");
	if (!urlOtp) return null;
	params.delete("pair");
	const cleanSearch = params.toString();
	const cleanUrl = `${window.location.pathname}${cleanSearch ? `?${cleanSearch}` : ""}${window.location.hash}`;
	window.history.replaceState(null, "", cleanUrl);
	return urlOtp;
}

function buildCandidateOrigins(savedOrigin: string): string[] {
	const current = defaultGatewayOrigin();
	if (current && current !== savedOrigin) return [current, savedOrigin];
	return [savedOrigin];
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
					更换配对码 / 切换桌面
				</button>
			</div>
		</div>
	);
}

interface PairingFormProps {
	gatewayOrigin: string;
	otp: string;
	deviceName: string;
	rememberDevice: boolean;
	busy: boolean;
	statusText: string | null;
	onOriginChange: (v: string) => void;
	onOtpChange: (v: string) => void;
	onNameChange: (v: string) => void;
	onRememberChange: (v: boolean) => void;
	onSubmit: (event: React.FormEvent<HTMLFormElement>) => void;
}

function PairingForm(p: PairingFormProps) {
	const originId = useId();
	const otpId = useId();
	const otpHintId = useId();
	const nameId = useId();
	const rememberId = useId();
	return (
		<form className="v2-mpair-form" onSubmit={p.onSubmit}>
			<div className="v2-mpair-field">
				<label className="v2-mpair-label" htmlFor={originId}>
					桌面网关地址
				</label>
				<input
					id={originId}
					type="url"
					className="v2-mpair-input is-mono"
					placeholder="http://192.168.x.x:17321"
					value={p.gatewayOrigin}
					disabled={p.busy}
					onChange={(e) => p.onOriginChange(e.target.value)}
					required
				/>
			</div>
			<div className="v2-mpair-field">
				<label className="v2-mpair-label" htmlFor={otpId}>
					6 位数字配对码（5 分钟有效）
				</label>
				<p id={otpHintId} className="v2-mpair-hint">
					直接输入桌面端显示的 6 位数字即可，空格有无均可
				</p>
				<input
					id={otpId}
					type="text"
					inputMode="numeric"
					pattern="[0-9\s-]*"
					maxLength={12}
					className="v2-mpair-input is-mono v2-mpair-otp-input"
					placeholder="000 000"
					autoComplete="one-time-code"
					aria-describedby={otpHintId}
					value={p.otp}
					disabled={p.busy}
					onChange={(e) => p.onOtpChange(e.target.value)}
					required
				/>
			</div>
			<div className="v2-mpair-field">
				<label className="v2-mpair-label" htmlFor={nameId}>
					设备名称
				</label>
				<input
					id={nameId}
					type="text"
					className="v2-mpair-input"
					value={p.deviceName}
					disabled={p.busy}
					onChange={(e) => p.onNameChange(e.target.value)}
				/>
			</div>
			<label className="v2-mpair-remember" htmlFor={rememberId}>
				<input
					id={rememberId}
					type="checkbox"
					checked={p.rememberDevice}
					disabled={p.busy}
					data-testid="v2-mobile-remember-device"
					onChange={(e) => p.onRememberChange(e.target.checked)}
				/>
				<span>记住此设备（下次打开自动连接，免重新配对）</span>
			</label>
			{p.statusText && (
				<p className="v2-mpair-alert" role="alert" data-testid="v2-mobile-pairing-status">
					{p.statusText}
				</p>
			)}
			<button
				type="submit"
				className="v2-mpair-submit"
				disabled={p.busy}
				data-testid="v2-mobile-pairing-submit"
			>
				{p.busy ? "正在连接…" : "配对并进入工作台"}
			</button>
		</form>
	);
}

/** 移动端无 window.pi 时的配对门禁：支持 6 位纯数字配对码、同源 Cookie 免重配自动重连，网络波动不误删已记住凭据。 */
export function MobilePairingGate({ initialNotice, onPaired }: MobilePairingGateProps) {
	const [gatewayOrigin, setGatewayOrigin] = useState(defaultGatewayOrigin);
	const [otp, setOtp] = useState("");
	const [deviceName, setDeviceName] = useState(() => detectMobileClientInfo().deviceName);
	const [rememberDevice, setRememberDevice] = useState(true);
	const [rememberedOffline, setRememberedOffline] = useState<MobileCredentials | null>(null);
	const [busy, setBusy] = useState(true);
	const [statusText, setStatusText] = useState<string | null>(initialNotice ?? null);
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
		[onPaired],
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
						setGatewayOrigin(origin);
						setStatusText(
							"该设备已被桌面端移除，请重新扫码或输入 6 位配对码 / Device removed on desktop, please pair again",
						);
						return "revoked";
					}
				}
			}
			setRememberedOffline(saved);
			setGatewayOrigin(defaultGatewayOrigin() || saved.gatewayOrigin);
			setStatusText("已记住设备 · 暂时无法连接桌面端，待桌面启动后点击重连即可，无需重新配对");
			return "offline";
		},
		[onPaired],
	);

	useEffect(() => {
		if (bootstrappedRef.current) return;
		bootstrappedRef.current = true;
		async function bootstrap() {
			const urlOtp = consumePairOtpFromUrl();
			const origin = defaultGatewayOrigin();
			if (urlOtp && origin) {
				await completePairing(origin, urlOtp, detectMobileClientInfo().deviceName, true);
				return;
			}
			const saved = await loadMobileCredentials();
			if (saved) {
				const outcome = await attemptSavedReconnect(saved);
				if (outcome === "connected") return;
				setBusy(false);
				return;
			}
			if (origin) {
				const cookieCreds = await probeCookieSession(origin);
				if (cookieCreds) {
					const outcome = await attemptSavedReconnect(cookieCreds);
					if (outcome === "connected") return;
				}
			}
			setBusy(false);
		}
		void bootstrap();
	}, [attemptSavedReconnect, completePairing]);

	const handleReconnectNow = () => {
		if (!rememberedOffline) return;
		setBusy(true);
		setStatusText("正在重新连接桌面端…");
		void attemptSavedReconnect(rememberedOffline).then((outcome) => {
			if (outcome !== "connected") setBusy(false);
		});
	};

	const handleSwitchPairing = () => {
		if (rememberedOffline) {
			setGatewayOrigin(defaultGatewayOrigin() || rememberedOffline.gatewayOrigin);
			setDeviceName(rememberedOffline.deviceName);
		}
		setRememberedOffline(null);
		setStatusText(null);
	};

	const handleSubmit = (event: React.FormEvent<HTMLFormElement>) => {
		event.preventDefault();
		const normalized = normalizeOrigin(gatewayOrigin);
		if (!normalized || !otp.trim()) {
			setStatusText("请填写桌面网关地址与 6 位数字配对码 / Enter gateway URL and 6-digit code");
			return;
		}
		void completePairing(normalized, otp, deviceName, rememberDevice);
	};

	return (
		<main className="v2-mpair-page" data-testid="v2-mobile-pairing-gate">
			<section className="v2-mpair-card" aria-label="Drone Mobile Pairing">
				<header className="v2-mpair-head">
					<p className="v2-mpair-kicker">Drone Mobile Link</p>
					<h1 className="v2-mpair-title">连接桌面研究台</h1>
					<p className="v2-mpair-sub">
						扫描桌面端「手机互联」二维码，或输入 6 位数字配对码；勾选记住设备后，下次打开免配对直连。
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
					<PairingForm
						gatewayOrigin={gatewayOrigin}
						otp={otp}
						deviceName={deviceName}
						rememberDevice={rememberDevice}
						busy={busy}
						statusText={statusText}
						onOriginChange={setGatewayOrigin}
						onOtpChange={setOtp}
						onNameChange={setDeviceName}
						onRememberChange={setRememberDevice}
						onSubmit={handleSubmit}
					/>
				)}
			</section>
		</main>
	);
}
