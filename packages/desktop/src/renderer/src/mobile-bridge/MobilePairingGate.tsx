import { useCallback, useEffect, useId, useState } from "react";
import {
	clearMobileCredentials,
	detectMobileClientInfo,
	loadMobileCredentials,
	type MobileCredentials,
	saveMobileCredentials,
} from "./device-credentials";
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
): Promise<MobileCredentials> {
	const { platform } = detectMobileClientInfo();
	const response = await fetch(`${gatewayOrigin}/mobile/pair`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ otp: otp.trim(), deviceName: deviceName.trim(), platform }),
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
	return { gatewayOrigin, deviceToken: body.deviceToken, deviceName: deviceName.trim() || "Mobile Device" };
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

function PairingForm({
	gatewayOrigin,
	otp,
	deviceName,
	busy,
	statusText,
	onOriginChange,
	onOtpChange,
	onNameChange,
	onSubmit,
}: {
	gatewayOrigin: string;
	otp: string;
	deviceName: string;
	busy: boolean;
	statusText: string | null;
	onOriginChange: (v: string) => void;
	onOtpChange: (v: string) => void;
	onNameChange: (v: string) => void;
	onSubmit: (event: React.FormEvent<HTMLFormElement>) => void;
}) {
	const originId = useId();
	const otpId = useId();
	const nameId = useId();
	return (
		<form className="v2-mpair-form" onSubmit={onSubmit}>
			<div className="v2-mpair-field">
				<label className="v2-mpair-label" htmlFor={originId}>
					桌面网关地址
				</label>
				<input
					id={originId}
					type="url"
					className="v2-mpair-input is-mono"
					placeholder="http://192.168.x.x:17321"
					value={gatewayOrigin}
					disabled={busy}
					onChange={(e) => onOriginChange(e.target.value)}
					required
				/>
			</div>
			<div className="v2-mpair-field">
				<label className="v2-mpair-label" htmlFor={otpId}>
					60s 一次性配对码
				</label>
				<input
					id={otpId}
					type="text"
					className="v2-mpair-input is-mono"
					placeholder="DRN-000-000"
					autoComplete="one-time-code"
					value={otp}
					disabled={busy}
					onChange={(e) => onOtpChange(e.target.value)}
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
					value={deviceName}
					disabled={busy}
					onChange={(e) => onNameChange(e.target.value)}
				/>
			</div>
			{statusText && (
				<p className="v2-mpair-alert" role="alert" data-testid="v2-mobile-pairing-status">
					{statusText}
				</p>
			)}
			<button
				type="submit"
				className="v2-mpair-submit"
				disabled={busy}
				data-testid="v2-mobile-pairing-submit"
			>
				{busy ? "正在连接…" : "配对并进入工作台"}
			</button>
		</form>
	);
}

/** 移动端无 window.pi 时的配对门禁：支持 ?pair=DRN-xxx-xxx 自动配对并擦除 URL 参数，或手动输入网关与配对码。 */
export function MobilePairingGate({ initialNotice, onPaired }: MobilePairingGateProps) {
	const [gatewayOrigin, setGatewayOrigin] = useState(defaultGatewayOrigin);
	const [otp, setOtp] = useState("");
	const [deviceName, setDeviceName] = useState(() => detectMobileClientInfo().deviceName);
	const [busy, setBusy] = useState(true);
	const [statusText, setStatusText] = useState<string | null>(initialNotice ?? null);

	const completePairing = useCallback(
		async (origin: string, code: string, name: string) => {
			setBusy(true);
			setStatusText(null);
			try {
				const creds = await exchangeOtpForCredentials(origin, code, name);
				await saveMobileCredentials(creds);
				await onPaired(creds);
			} catch (error) {
				setStatusText(error instanceof Error ? error.message : String(error));
				setBusy(false);
			}
		},
		[onPaired],
	);

	useEffect(() => {
		let cancelled = false;
		async function bootstrap() {
			const urlOtp = consumePairOtpFromUrl();
			const origin = defaultGatewayOrigin();
			if (urlOtp && origin) {
				if (!cancelled) await completePairing(origin, urlOtp, detectMobileClientInfo().deviceName);
				return;
			}
			const saved = await loadMobileCredentials();
			if (saved && !cancelled) {
				try {
					await onPaired(saved);
					return;
				} catch {
					await clearMobileCredentials();
					if (!cancelled) {
						setGatewayOrigin(saved.gatewayOrigin);
						setStatusText(
							"设备授权已失效，请重新扫码或输入 60s 配对码 / Authorization expired, please pair again",
						);
					}
				}
			}
			if (!cancelled) setBusy(false);
		}
		void bootstrap();
		return () => {
			cancelled = true;
		};
	}, [completePairing, onPaired]);

	const handleSubmit = (event: React.FormEvent<HTMLFormElement>) => {
		event.preventDefault();
		const normalized = normalizeOrigin(gatewayOrigin);
		if (!normalized || !otp.trim()) {
			setStatusText("请填写桌面网关地址与 6 位配对码 / Enter gateway URL and 6-digit code");
			return;
		}
		void completePairing(normalized, otp, deviceName);
	};

	return (
		<main className="v2-mpair-page" data-testid="v2-mobile-pairing-gate">
			<section className="v2-mpair-card" aria-label="Drone Mobile Pairing">
				<header className="v2-mpair-head">
					<p className="v2-mpair-kicker">Drone Mobile Link</p>
					<h1 className="v2-mpair-title">连接桌面研究台</h1>
					<p className="v2-mpair-sub">
						扫描桌面端「手机互联」二维码，或输入网关地址与 60s 一次性配对码即可接入当前工作台。
					</p>
				</header>
				<PairingForm
					gatewayOrigin={gatewayOrigin}
					otp={otp}
					deviceName={deviceName}
					busy={busy}
					statusText={statusText}
					onOriginChange={setGatewayOrigin}
					onOtpChange={setOtp}
					onNameChange={setDeviceName}
					onSubmit={handleSubmit}
				/>
			</section>
		</main>
	);
}
