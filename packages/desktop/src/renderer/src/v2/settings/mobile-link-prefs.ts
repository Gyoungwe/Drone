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

/** 使用 CSPRNG + 拒绝采样生成无偏 6 位分组一次性配对码预览（如 DRN-482-917），仅作本地 60s 预览演示。 */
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
	const code = digits.join("");
	return `DRN-${code.slice(0, 3)}-${code.slice(3, 6)}`;
}

export interface QrPreviewCell {
	id: string;
	x: number;
	y: number;
}

/** 根据配对码生成稳定的 21×21 二维码预览点阵（含三处定位角标）。 */
export function buildQrPreviewCells(seed: string): QrPreviewCell[] {
	const size = 21;
	const grid: boolean[][] = Array.from({ length: size }, () => Array<boolean>(size).fill(false));
	const setCell = (r: number, c: number, val: boolean) => {
		const row = grid[r];
		if (row && c >= 0 && c < size) row[c] = val;
	};
	const stampFinder = (r0: number, c0: number) => {
		for (let r = 0; r < 7; r += 1) {
			for (let c = 0; c < 7; c += 1) {
				const border = r === 0 || r === 6 || c === 0 || c === 6;
				const center = r >= 2 && r <= 4 && c >= 2 && c <= 4;
				setCell(r0 + r, c0 + c, border || center);
			}
		}
	};
	stampFinder(0, 0);
	stampFinder(0, size - 7);
	stampFinder(size - 7, 0);

	let hash = 2166136261;
	for (let i = 0; i < seed.length; i += 1) {
		hash ^= seed.charCodeAt(i);
		hash = Math.imul(hash, 16777619);
	}
	for (let r = 0; r < size; r += 1) {
		for (let c = 0; c < size; c += 1) {
			const inTopLeft = r < 8 && c < 8;
			const inTopRight = r < 8 && c >= size - 8;
			const inBottomLeft = r >= size - 8 && c < 8;
			if (inTopLeft || inTopRight || inBottomLeft) continue;
			hash = Math.imul(hash ^ (r * 31 + c * 17), 16777619) >>> 0;
			setCell(r, c, (hash & 3) === 0 || ((r + c) % 5 === 0 && (hash & 1) === 1));
		}
	}
	const cells: QrPreviewCell[] = [];
	for (let r = 0; r < size; r += 1) {
		const row = grid[r];
		if (!row) continue;
		for (let c = 0; c < size; c += 1) {
			if (row[c]) cells.push({ id: `qr-${r}-${c}`, x: c, y: r });
		}
	}
	return cells;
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
