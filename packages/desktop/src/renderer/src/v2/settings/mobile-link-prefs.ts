import { create } from "zustand";

export type MobileAccessMode = "collaborate" | "readonly";

export interface MobileLinkChannels {
	lan: boolean;
	tailscale: boolean;
	cloudflareTunnel: boolean;
}

export interface MobileLinkPrefs {
	enabled: boolean;
	accessMode: MobileAccessMode;
	channels: MobileLinkChannels;
}

export const MOBILE_LINK_STORAGE_KEY = "drone.v2.mobileLink";

export const DEFAULT_MOBILE_LINK_PREFS: MobileLinkPrefs = {
	enabled: false,
	accessMode: "collaborate",
	channels: {
		lan: true,
		tailscale: true,
		cloudflareTunnel: false,
	},
};

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function cloneDefaultPrefs(): MobileLinkPrefs {
	return {
		enabled: DEFAULT_MOBILE_LINK_PREFS.enabled,
		accessMode: DEFAULT_MOBILE_LINK_PREFS.accessMode,
		channels: { ...DEFAULT_MOBILE_LINK_PREFS.channels },
	};
}

function readOwnBoolean(record: Record<string, unknown>, key: string, fallback: boolean): boolean {
	if (!Object.hasOwn(record, key)) return fallback;
	const value = record[key];
	return typeof value === "boolean" ? value : fallback;
}

export function parseMobileLinkPrefs(raw: string | null): MobileLinkPrefs {
	if (!raw) return cloneDefaultPrefs();
	try {
		const parsed: unknown = JSON.parse(raw);
		if (!isRecord(parsed)) return cloneDefaultPrefs();
		const enabled = readOwnBoolean(parsed, "enabled", DEFAULT_MOBILE_LINK_PREFS.enabled);
		const rawMode = Object.hasOwn(parsed, "accessMode") ? parsed.accessMode : undefined;
		const accessMode: MobileAccessMode =
			rawMode === "collaborate" || rawMode === "readonly" ? rawMode : DEFAULT_MOBILE_LINK_PREFS.accessMode;
		const rawChannels = Object.hasOwn(parsed, "channels") ? parsed.channels : undefined;
		const ch = isRecord(rawChannels) ? rawChannels : {};
		return {
			enabled,
			accessMode,
			channels: {
				lan: readOwnBoolean(ch, "lan", DEFAULT_MOBILE_LINK_PREFS.channels.lan),
				tailscale: readOwnBoolean(ch, "tailscale", DEFAULT_MOBILE_LINK_PREFS.channels.tailscale),
				cloudflareTunnel: readOwnBoolean(
					ch,
					"cloudflareTunnel",
					DEFAULT_MOBILE_LINK_PREFS.channels.cloudflareTunnel,
				),
			},
		};
	} catch {
		return cloneDefaultPrefs();
	}
}

function readStoredPrefs(): MobileLinkPrefs {
	try {
		if (typeof localStorage === "undefined") return DEFAULT_MOBILE_LINK_PREFS;
		return parseMobileLinkPrefs(localStorage.getItem(MOBILE_LINK_STORAGE_KEY));
	} catch {
		return DEFAULT_MOBILE_LINK_PREFS;
	}
}

function writeStoredPrefs(prefs: MobileLinkPrefs): void {
	try {
		if (typeof localStorage !== "undefined") {
			localStorage.setItem(MOBILE_LINK_STORAGE_KEY, JSON.stringify(prefs));
		}
	} catch {
		// 隐私模式或存储配额受限时忽略持久化
	}
}

/** 使用 CSPRNG + 拒绝采样生成无偏 6 位纯数字一次性配对码（如 482915），仅作本地预览演示。 */
export function generatePairingOtp(): string {
	const cryptoObj = globalThis.crypto;
	if (!cryptoObj || typeof cryptoObj.getRandomValues !== "function") {
		throw new Error("Secure random generator (crypto.getRandomValues) is unavailable");
	}
	const digits: string[] = [];
	const buf = new Uint8Array(12);
	while (digits.length < 6) {
		cryptoObj.getRandomValues(buf);
		for (const byte of buf) {
			if (byte < 250) {
				digits.push(String(byte % 10));
				if (digits.length === 6) break;
			}
		}
	}
	return digits.join("");
}

/** 将 6 位数字配对码按 3+3 分组展示（如 482915 -> 482 915），方便手机端阅读输入。 */
export function formatPairingOtp(raw: string): string {
	const cleaned = raw
		.trim()
		.toUpperCase()
		.replace(/^DRN-?/, "")
		.replaceAll(/[\s-]+/g, "");
	if (/^\d{6}$/.test(cleaned)) return `${cleaned.slice(0, 3)} ${cleaned.slice(3, 6)}`;
	return raw;
}

interface MobileLinkStore extends MobileLinkPrefs {
	setEnabled: (enabled: boolean) => void;
	setAccessMode: (accessMode: MobileAccessMode) => void;
	setChannel: (key: keyof MobileLinkChannels, value: boolean) => void;
}

const initial = readStoredPrefs();

export const useMobileLinkPrefs = create<MobileLinkStore>((set, get) => ({
	...initial,
	setEnabled: (enabled) => {
		const next: MobileLinkPrefs = { enabled, accessMode: get().accessMode, channels: get().channels };
		writeStoredPrefs(next);
		set({ enabled });
	},
	setAccessMode: (accessMode) => {
		const next: MobileLinkPrefs = { enabled: get().enabled, accessMode, channels: get().channels };
		writeStoredPrefs(next);
		set({ accessMode });
	},
	setChannel: (key, value) => {
		const channels: MobileLinkChannels = { ...get().channels, [key]: value };
		const next: MobileLinkPrefs = { enabled: get().enabled, accessMode: get().accessMode, channels };
		writeStoredPrefs(next);
		set({ channels });
	},
}));
