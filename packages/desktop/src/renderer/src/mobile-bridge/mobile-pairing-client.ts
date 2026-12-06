import { detectMobileClientInfo, type MobileCredentials } from "./device-credentials";

export function defaultGatewayOrigin(): string {
	if (typeof window === "undefined") return "";
	const { protocol, origin } = window.location;
	return protocol === "http:" || protocol === "https:" ? origin : "";
}

export function normalizeOrigin(raw: string): string {
	const trimmed = raw.trim().replace(/\/+$/, "");
	if (!trimmed) return "";
	return /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
}

export async function exchangeOtpForCredentials(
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
				? "扫码链接无效或已过期，请在桌面端刷新二维码后重新扫码 / QR link invalid or expired"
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

export async function probeCookieSession(origin: string): Promise<MobileCredentials | null> {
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

export function consumePairOtpFromUrl(): string | null {
	const params = new URLSearchParams(window.location.search);
	const urlOtp = params.get("pair");
	if (!urlOtp) return null;
	params.delete("pair");
	const cleanSearch = params.toString();
	const cleanUrl = `${window.location.pathname}${cleanSearch ? `?${cleanSearch}` : ""}${window.location.hash}`;
	window.history.replaceState(null, "", cleanUrl);
	return urlOtp;
}

export function buildCandidateOrigins(savedOrigin: string): string[] {
	const current = defaultGatewayOrigin();
	if (current && current !== savedOrigin) return [current, savedOrigin];
	return [savedOrigin];
}
