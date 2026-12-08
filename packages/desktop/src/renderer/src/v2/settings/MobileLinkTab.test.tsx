// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useI18nStore } from "../../i18n";
import {
	clearMobileCredentials,
	loadMobileCredentials,
	saveMobileCredentials,
} from "../../mobile-bridge/device-credentials";
import { MobilePairingGate } from "../../mobile-bridge/MobilePairingGate";
import { MobileAuthError } from "../../mobile-bridge/ws-ipc-transport";
import { useSettingsStore } from "../../stores/settings";
import { useMobileNavStore } from "../mobile/use-mobile-layout";
import { MobileLinkView } from "./MobileLinkTab";
import {
	DEFAULT_MOBILE_LINK_PREFS,
	formatPairingOtp,
	generatePairingOtp,
	MOBILE_LINK_STORAGE_KEY,
	parseMobileLinkPrefs,
	useMobileLinkPrefs,
} from "./mobile-link-prefs";

beforeEach(() => {
	localStorage.clear();
	useI18nStore.setState({ language: "zh" });
	useMobileLinkPrefs.setState(DEFAULT_MOBILE_LINK_PREFS);
	useMobileNavStore.setState({ forcedPreview: false, tab: "inbox" });
	useSettingsStore.setState({ open: true, category: "appearance" });
});

afterEach(() => {
	cleanup();
});

describe("mobile-link-prefs", () => {
	it("validates stored fields and falls back on malformed JSON", () => {
		expect(parseMobileLinkPrefs(null)).toEqual(DEFAULT_MOBILE_LINK_PREFS);
		expect(parseMobileLinkPrefs("{broken")).toEqual(DEFAULT_MOBILE_LINK_PREFS);
		expect(
			parseMobileLinkPrefs(
				JSON.stringify({
					enabled: true,
					accessMode: "readonly",
					channels: { lan: false, tailscale: true, cloudflareTunnel: true },
				}),
			),
		).toEqual({
			enabled: true,
			accessMode: "readonly",
			channels: { lan: false, tailscale: true, cloudflareTunnel: true },
		});
		expect(
			parseMobileLinkPrefs(JSON.stringify({ enabled: "yes", accessMode: "admin", channels: "bad" })),
		).toEqual(DEFAULT_MOBILE_LINK_PREFS);
	});

	it("blocks prototype pollution payloads and returns isolated default clones", () => {
		const poisoned = parseMobileLinkPrefs(
			'{"__proto__":{"polluted":true},"constructor":{"prototype":{"polluted":true}},"enabled":true,"accessMode":"readonly","channels":{"__proto__":{"lan":false},"lan":false}}',
		);
		expect(poisoned).toEqual({
			enabled: true,
			accessMode: "readonly",
			channels: { lan: false, tailscale: true, cloudflareTunnel: false },
		});
		expect(({} as Record<string, unknown>).polluted).toBeUndefined();
		expect(Object.hasOwn(poisoned, "polluted")).toBe(false);

		const a = parseMobileLinkPrefs(null);
		a.channels.lan = false;
		expect(DEFAULT_MOBILE_LINK_PREFS.channels.lan).toBe(true);
		expect(parseMobileLinkPrefs(null).channels.lan).toBe(true);
	});

	it("generates unbiased pairing OTP strictly via CSPRNG rejection sampling", () => {
		const spy = vi.spyOn(globalThis.crypto, "getRandomValues").mockImplementation((arr) => {
			const bytes = arr as Uint8Array;
			// Leading 250..255 must be rejected to avoid modulo bias; next 6 bytes yield 1,2,3,4,5,6.
			bytes.set([255, 254, 253, 252, 251, 250, 11, 22, 33, 44, 55, 66]);
			return arr;
		});
		try {
			expect(generatePairingOtp()).toBe("123456");
			expect(formatPairingOtp("123456")).toBe("123 456");
			expect(spy).toHaveBeenCalledTimes(1);
		} finally {
			spy.mockRestore();
		}
	});
});

describe("MobileLinkView", () => {
	it("persists toggles and access mode changes to localStorage and wires explicit labels", () => {
		render(<MobileLinkView />);

		expect(screen.getByTestId("v2-mobile-link")).toBeTruthy();
		expect(screen.getByTestId("v2-settings-mobile")).toBeTruthy();
		expect(screen.getByTestId("v2-mlink-desktop-only").textContent).toContain("API / OAuth");
		expect(screen.getByTestId("v2-mlink-devices-empty")).toBeTruthy();

		// Explicit <label htmlFor> association for all 4 switches
		for (const [text, id] of [
			["启用手机端网页互联", "v2-mlink-enable"],
			["局域网直连（Wi-Fi / 热点）", "v2-mlink-lan"],
			["Tailscale 跨网直连与 iPhone 推送", "v2-mlink-tailscale"],
			["临时 Cloudflare Tunnel 应急通道", "v2-mlink-cloudflare"],
		] as const) {
			const label = screen.getByText(text);
			expect(label.tagName).toBe("LABEL");
			expect(label.getAttribute("for")).toBe(id);
		}

		const enableSwitch = screen.getByRole("switch", { name: "启用手机端网页互联" });
		fireEvent.click(enableSwitch);
		expect(useMobileLinkPrefs.getState().enabled).toBe(true);

		fireEvent.click(screen.getByRole("button", { name: "仅观察只读" }));
		expect(useMobileLinkPrefs.getState().accessMode).toBe("readonly");

		const stored = parseMobileLinkPrefs(localStorage.getItem(MOBILE_LINK_STORAGE_KEY));
		expect(stored.enabled).toBe(true);
		expect(stored.accessMode).toBe("readonly");
	});

	it("renders QR-only pairing without 6-digit code UI and toggles mobile preview", () => {
		render(<MobileLinkView />);

		expect(screen.getByTestId("v2-mlink-qr-svg")).toBeTruthy();
		expect(screen.queryByTestId("v2-mlink-otp-code")).toBeNull();
		expect(screen.queryByTestId("v2-mlink-copy-otp")).toBeNull();

		fireEvent.click(screen.getByTestId("v2-mlink-refresh-otp"));
		expect(screen.getByTestId("v2-mlink-qr-svg")).toBeTruthy();

		fireEvent.click(screen.getByTestId("v2-mlink-preview-mobile"));
		expect(useMobileNavStore.getState().forcedPreview).toBe(true);
		expect(useSettingsStore.getState().open).toBe(false);
	});
});

function makeMockMobileLinkState() {
	return {
		enabled: true,
		listening: true,
		port: 17321,
		urls: {
			lan: ["http://192.168.1.20:17321"],
			tunnel: ["http://10.126.126.10:17321"],
			loopback: "http://127.0.0.1:17321",
		},
		accessMode: "collaborate" as const,
		channels: { lan: true, tailscale: true, cloudflareTunnel: false },
		pairing: {
			otp: "901234",
			expiresAt: Date.now() + 300_000,
			pairUrl: "http://10.126.126.10:17321/?pair=901234",
		},
		devices: [
			{
				id: "dev-1",
				name: "iPhone 15 Pro",
				platform: "ios",
				pairedAt: Date.now() - 10_000,
				lastSeenAt: Date.now(),
				connected: true,
			},
		],
	};
}

describe("MobileLinkView live host integration", () => {
	it("binds live window.pi.mobileLink state, renders real uqr SVG, endpoints, and revokes devices", async () => {
		const state = makeMockMobileLinkState();
		const revokeDevice = vi.fn(async () => ({ ...state, devices: [] }));
		Reflect.set(window, "pi", {
			mobileLink: {
				getState: vi.fn(async () => state),
				setPrefs: vi.fn(async () => state),
				refreshOtp: vi.fn(async () => state),
				revokeDevice,
				onChanged: vi.fn(() => () => undefined),
			},
		});
		try {
			render(<MobileLinkView />);
			expect(await screen.findByText("iPhone 15 Pro")).toBeTruthy();
			expect(screen.getByTestId("v2-mlink-qr-svg")).toBeTruthy();
			expect(screen.getByTestId("v2-mlink-endpoints").textContent).toContain("http://10.126.126.10:17321");
			fireEvent.click(screen.getByTestId("v2-mlink-revoke-device"));
			expect(revokeDevice).toHaveBeenCalledWith("dev-1");
		} finally {
			Reflect.deleteProperty(window, "pi");
		}
	});

	it("disables sub-channel switches, refresh OTP, and guards pairing card when master toggle is off", async () => {
		const state = { ...makeMockMobileLinkState(), enabled: false };
		Reflect.set(window, "pi", {
			mobileLink: {
				getState: vi.fn(async () => state),
				setPrefs: vi.fn(async () => state),
				refreshOtp: vi.fn(async () => state),
				revokeDevice: vi.fn(async () => state),
				onChanged: vi.fn(() => () => undefined),
			},
		});
		try {
			render(<MobileLinkView />);
			expect(await screen.findByTestId("v2-mlink-off-hint")).toBeTruthy();
			expect(screen.getByTestId("v2-mlink-pairing-guard").getAttribute("aria-disabled")).toBe("true");
			expect((screen.getByTestId("v2-mlink-refresh-otp") as HTMLButtonElement).disabled).toBe(true);
			expect((document.getElementById("v2-mlink-lan") as HTMLButtonElement).disabled).toBe(true);
			expect((document.getElementById("v2-mlink-tailscale") as HTMLButtonElement).disabled).toBe(true);
			expect((document.getElementById("v2-mlink-cloudflare") as HTMLButtonElement).disabled).toBe(true);
		} finally {
			Reflect.deleteProperty(window, "pi");
		}
	});
});

describe("MobilePairingGate remembered device & QR-only guidance", () => {
	let fetchSpy: { mockRestore: () => void } | null = null;

	beforeEach(async () => {
		await clearMobileCredentials();
		sessionStorage.clear();
		fetchSpy = vi
			.spyOn(globalThis, "fetch")
			.mockResolvedValue(new Response(JSON.stringify({ ok: false }), { status: 401 }));
	});

	afterEach(() => {
		fetchSpy?.mockRestore();
		fetchSpy = null;
	});

	it("renders QR-only guidance card without manual 6-digit pairing input", async () => {
		render(<MobilePairingGate onPaired={vi.fn(async () => undefined)} />);
		expect(await screen.findByTestId("v2-mobile-qr-only-card")).toBeTruthy();
		expect(screen.queryByPlaceholderText("000 000")).toBeNull();
	});

	it("preserves remembered credentials on transient network error and shows reconnect card", async () => {
		await saveMobileCredentials(
			{ gatewayOrigin: "http://192.168.1.99:17321", deviceToken: "tok-remembered", deviceName: "Lab iPhone" },
			true,
		);
		const onPaired = vi.fn(async () => {
			throw new Error("Unable to connect to Mobile Gateway");
		});
		render(<MobilePairingGate onPaired={onPaired} />);
		expect(await screen.findByTestId("v2-mobile-remembered-card")).toBeTruthy();
		expect(screen.getByTestId("v2-mobile-reconnect-now")).toBeTruthy();
		const stillSaved = await loadMobileCredentials();
		expect(stillSaved?.deviceToken).toBe("tok-remembered");
	});

	it("clears credentials only when server rejects token with MobileAuthError", async () => {
		await saveMobileCredentials(
			{ gatewayOrigin: "http://192.168.1.99:17321", deviceToken: "tok-revoked", deviceName: "Old Phone" },
			true,
		);
		const onPaired = vi.fn(async () => {
			throw new MobileAuthError("Device authorization revoked or invalid");
		});
		render(<MobilePairingGate onPaired={onPaired} />);
		await waitFor(async () => {
			expect(await loadMobileCredentials()).toBeNull();
		});
		expect(await screen.findByTestId("v2-mobile-pairing-status")).toBeTruthy();
	});
});
