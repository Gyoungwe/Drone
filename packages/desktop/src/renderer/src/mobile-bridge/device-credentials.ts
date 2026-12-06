import { Capacitor } from "@capacitor/core";
import { Preferences } from "@capacitor/preferences";

export interface MobileCredentials {
	gatewayOrigin: string;
	deviceToken: string;
	deviceName: string;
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

/** 读取持久化设备凭据：优先 @capacitor/preferences，Web/测试环境优雅回退 localStorage。 */
export async function loadMobileCredentials(): Promise<MobileCredentials | null> {
	try {
		const { value } = await Preferences.get({ key: CREDENTIALS_KEY });
		if (value) {
			const parsed: unknown = JSON.parse(value);
			if (isValidCredentials(parsed)) return parsed;
		}
	} catch {
		// Fall back to localStorage
	}
	try {
		if (typeof localStorage === "undefined") return null;
		const raw = localStorage.getItem(CREDENTIALS_KEY);
		if (!raw) return null;
		const parsed: unknown = JSON.parse(raw);
		return isValidCredentials(parsed) ? parsed : null;
	} catch {
		return null;
	}
}

/** 持久化设备凭据。 */
export async function saveMobileCredentials(creds: MobileCredentials): Promise<void> {
	const serialized = JSON.stringify(creds);
	try {
		await Preferences.set({ key: CREDENTIALS_KEY, value: serialized });
	} catch {
		// Ignore preference error and fall through to localStorage
	}
	try {
		if (typeof localStorage !== "undefined") {
			localStorage.setItem(CREDENTIALS_KEY, serialized);
		}
	} catch {
		// Ignore storage quota error
	}
}

/** 清除本地设备凭据（吊销或退出配对时调用）。 */
export async function clearMobileCredentials(): Promise<void> {
	try {
		await Preferences.remove({ key: CREDENTIALS_KEY });
	} catch {
		// Ignore
	}
	try {
		if (typeof localStorage !== "undefined") {
			localStorage.removeItem(CREDENTIALS_KEY);
		}
	} catch {
		// Ignore
	}
}
