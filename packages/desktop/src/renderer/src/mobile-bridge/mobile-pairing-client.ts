import { Capacitor } from "@capacitor/core";
import { detectMobileClientInfo, type MobileCredentials } from "./device-credentials";

export function defaultGatewayOrigin(): string {
	if (typeof window === "undefined" || Capacitor.isNativePlatform()) return "";
	const { protocol, origin } = window.location;
	return protocol === "http:" || protocol === "https:" ? origin : "";
}

const FORBIDDEN_SCHEME_RE =
	/^(?:javascript|data|vbscript|file|blob|about|ftp|ftps|ws|wss|chrome|chrome-extension|drone):/i;
const EXPLICIT_SCHEME_RE = /^[a-z][a-z0-9+.-]*:\/\//i;

export function normalizeOrigin(raw: string): string {
	const trimmed = raw.trim().replace(/\/+$/, "");
	if (!trimmed) return "";
	if (/^https?:\/\//i.test(trimmed)) return trimmed;
	if (FORBIDDEN_SCHEME_RE.test(trimmed) || EXPLICIT_SCHEME_RE.test(trimmed)) return "";
	// Reject non-http(s) single-colon schemes (e.g. `mailto:a`, `custom:foo`) while keeping bare `host:port`.
	const colonScheme = /^([a-z][a-z0-9+.-]*):(.*)$/i.exec(trimmed);
	if (colonScheme && !/^\d+(?:[/?#].*)?$/.test(colonScheme[2] ?? "")) return "";
	return `http://${trimmed}`;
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

/** 解析手动输入的网关地址、完整配对链接（?pair=...）或自定义协议 Deep Link（drone://pair?origin=...&pair=...）。 */
export function parsePairingInput(rawInput: string, rawOtp: string): { origin: string; otp: string } | null {
	const trimmedInput = rawInput.trim();
	const fallbackOtp = rawOtp.trim();
	if (!trimmedInput) return null;
	if (/^drone:\/\//i.test(trimmedInput)) {
		try {
			const parsed = new URL(trimmedInput);
			if (parsed.hostname.toLowerCase() !== "pair") return null;
			const rawOrigin =
				parsed.searchParams.get("origin") ??
				parsed.searchParams.get("gateway") ??
				parsed.searchParams.get("url") ??
				"";
			const otp = (parsed.searchParams.get("pair") ?? parsed.searchParams.get("otp") ?? fallbackOtp).trim();
			const normalized = normalizeOrigin(rawOrigin);
			const originUrl = normalized ? new URL(normalized) : null;
			if (
				!originUrl ||
				(originUrl.protocol !== "http:" && originUrl.protocol !== "https:") ||
				originUrl.username ||
				originUrl.password ||
				!originUrl.hostname ||
				!otp
			) {
				return null;
			}
			return { origin: originUrl.origin, otp };
		} catch {
			return null;
		}
	}
	try {
		const normalized = normalizeOrigin(trimmedInput);
		if (!normalized) return null;
		const url = new URL(normalized);
		if (
			(url.protocol !== "http:" && url.protocol !== "https:") ||
			url.username ||
			url.password ||
			!url.hostname
		) {
			return null;
		}
		const urlOtp = (url.searchParams.get("pair") ?? url.searchParams.get("otp") ?? "").trim();
		const otp = urlOtp || fallbackOtp;
		if (!otp) return null;
		return { origin: url.origin, otp };
	} catch {
		return null;
	}
}

export function parsePairingDeepLink(rawUrl: string): { origin: string; otp: string } | null {
	return parsePairingInput(rawUrl, "");
}
