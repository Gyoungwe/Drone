import { Capacitor } from "@capacitor/core";
import { Preferences } from "@capacitor/preferences";

export interface MobileCredentials {
	gatewayOrigin: string;
	deviceToken: string;
	deviceName: string;
	remembered?: boolean;
}

const CREDENTIALS_KEY = "drone.mobile.credentials.v1";

function isValidCredentials(value: unknown): value is MobileCredentials {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const rec = value as Record<string, unknown>;
	return (
		typeof rec.gatewayOrigin === "string" &&
		rec.gatewayOrigin.length > 0 &&
		typeof rec.deviceToken === "string" &&
		rec.deviceToken.length > 0 &&
		typeof rec.deviceName === "string"
	);
}

/** 检测当前移动端平台与默认设备名（Capacitor 原生壳或移动浏览器）。 */
export function detectMobileClientInfo(): { platform: string; deviceName: string } {
	const capPlatform = Capacitor.getPlatform();
	if (capPlatform === "ios") return { platform: "ios", deviceName: "Drone iOS" };
	if (capPlatform === "android") return { platform: "android", deviceName: "Drone Android" };
	const ua = typeof navigator !== "undefined" ? navigator.userAgent : "";
	if (/iPhone|iPad|iPod/i.test(ua)) return { platform: "ios-web", deviceName: "iPhone Safari" };
	if (/Android/i.test(ua)) return { platform: "android-web", deviceName: "Android Browser" };
	return { platform: "web", deviceName: "Mobile Web" };
}

function parseStoredCredentials(raw: string | null): MobileCredentials | null {
	if (!raw) return null;
	try {
		const parsed: unknown = JSON.parse(raw);
		return isValidCredentials(parsed) ? parsed : null;
	} catch {
		return null;
	}
}

/** 读取设备凭据：优先持久化（@capacitor/preferences / localStorage），其次当前标签页 sessionStorage。 */
export async function loadMobileCredentials(): Promise<MobileCredentials | null> {
	try {
		const { value } = await Preferences.get({ key: CREDENTIALS_KEY });
		const parsed = parseStoredCredentials(value);
		if (parsed) return parsed;
	} catch {
		// Fall back to web storage
	}
	try {
		if (typeof localStorage !== "undefined") {
			const parsed = parseStoredCredentials(localStorage.getItem(CREDENTIALS_KEY));
			if (parsed) return parsed;
		}
	} catch {
		// Ignore localStorage access failure
	}
	try {
		if (typeof sessionStorage !== "undefined") {
			return parseStoredCredentials(sessionStorage.getItem(CREDENTIALS_KEY));
		}
	} catch {
		// Ignore sessionStorage access failure
	}
	return null;
}

/** 保存设备凭据：原生壳仅持久化至 Capacitor Preferences（避免明文双写 localStorage），网页端持久化至 localStorage。 */
export async function saveMobileCredentials(creds: MobileCredentials, remember = true): Promise<void> {
	const serialized = JSON.stringify({ ...creds, remembered: remember });
	if (!remember) {
		try {
			await Preferences.remove({ key: CREDENTIALS_KEY });
		} catch {
			// Ignore
		}
		try {
			if (typeof localStorage !== "undefined") localStorage.removeItem(CREDENTIALS_KEY);
		} catch {
			// Ignore
		}
		try {
			if (typeof sessionStorage !== "undefined") sessionStorage.setItem(CREDENTIALS_KEY, serialized);
		} catch {
			// Ignore storage quota error
		}
		return;
	}
	const isNative = Capacitor.isNativePlatform();
	let savedToPreferences = false;
	try {
		await Preferences.set({ key: CREDENTIALS_KEY, value: serialized });
		savedToPreferences = true;
	} catch {
		// Ignore preference error and fall through to localStorage on web
	}
	try {
		if (typeof localStorage !== "undefined") {
			if (isNative && savedToPreferences) localStorage.removeItem(CREDENTIALS_KEY);
			else localStorage.setItem(CREDENTIALS_KEY, serialized);
		}
	} catch {
		// Ignore storage quota error
	}
	try {
		if (typeof sessionStorage !== "undefined") sessionStorage.removeItem(CREDENTIALS_KEY);
	} catch {
		// Ignore
	}
}

/** 清除本地设备凭据（仅在服务端明确吊销或用户主动退出配对时调用）。 */
export async function clearMobileCredentials(): Promise<void> {
	try {
		await Preferences.remove({ key: CREDENTIALS_KEY });
	} catch {
		// Ignore
	}
	try {
		if (typeof localStorage !== "undefined") localStorage.removeItem(CREDENTIALS_KEY);
	} catch {
		// Ignore
	}
	try {
		if (typeof sessionStorage !== "undefined") sessionStorage.removeItem(CREDENTIALS_KEY);
	} catch {
		// Ignore
	}
}
