// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useI18nStore } from "../i18n";

const mocks = vi.hoisted(() => ({
	isNative: true,
	prefs: new Map<string, string>(),
	getLaunchUrl: vi.fn(async () => ({ url: "" })),
	addListener: vi.fn(async () => ({ remove: vi.fn(async () => undefined) })),
}));

vi.mock("@capacitor/core", () => ({
	Capacitor: {
		isNativePlatform: () => mocks.isNative,
		getPlatform: () => (mocks.isNative ? "android" : "web"),
	},
}));

vi.mock("@capacitor/preferences", () => ({
	Preferences: {
		get: vi.fn(async ({ key }: { key: string }) => ({ value: mocks.prefs.get(key) ?? null })),
		set: vi.fn(async ({ key, value }: { key: string; value: string }) => {
			mocks.prefs.set(key, value);
		}),
		remove: vi.fn(async ({ key }: { key: string }) => {
			mocks.prefs.delete(key);
		}),
	},
}));

vi.mock("@capacitor/app", () => ({
	App: {
		getLaunchUrl: mocks.getLaunchUrl,
		addListener: mocks.addListener,
	},
}));

import { loadMobileCredentials, saveMobileCredentials } from "./device-credentials";
import { MobilePairingGate } from "./MobilePairingGate";
import { parsePairingInput } from "./mobile-pairing-client";

beforeEach(() => {
	useI18nStore.setState({ language: "zh" });
	mocks.isNative = true;
	mocks.prefs.clear();
	localStorage.clear();
	sessionStorage.clear();
	mocks.getLaunchUrl.mockResolvedValue({ url: "" });
	mocks.addListener.mockResolvedValue({ remove: vi.fn(async () => undefined) });
});

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
});

describe("MobilePairingGate & device-credentials", () => {
	it("clears stored credentials when switching desktop pairing", async () => {
		await saveMobileCredentials({
			gatewayOrigin: "http://192.168.1.50:39281",
			deviceToken: "tok-old",
			deviceName: "Drone Android",
			remembered: true,
		});
		const onPaired = vi.fn(async () => {
			throw new Error("network unreachable");
		});

		render(<MobilePairingGate onPaired={onPaired} />);
		await waitFor(() => expect(screen.getByTestId("v2-mobile-remembered-card")).toBeTruthy());

		fireEvent.click(screen.getByTestId("v2-mobile-switch-pairing"));
		await waitFor(() => expect(screen.getByTestId("v2-mobile-qr-only-card")).toBeTruthy());
		expect(await loadMobileCredentials()).toBeNull();
	});

	it("supports manual pairing by pasting a full pairing link with ?pair= OTP", async () => {
		const fetchMock = vi.fn(async () => ({
			ok: true,
			status: 200,
			json: async () => ({ deviceToken: "tok-new" }),
		}));
		vi.stubGlobal("fetch", fetchMock);
		const onPaired = vi.fn(async () => undefined);

		render(<MobilePairingGate onPaired={onPaired} />);
		await waitFor(() => expect(screen.getByTestId("v2-mobile-pair-origin")).toBeTruthy());

		fireEvent.change(screen.getByTestId("v2-mobile-pair-origin"), {
			target: { value: "http://192.168.1.88:39281/?pair=654321" },
		});
		fireEvent.click(screen.getByTestId("v2-mobile-pair-submit"));

		await waitFor(() => {
			expect(onPaired).toHaveBeenCalledWith(
				expect.objectContaining({
					gatewayOrigin: "http://192.168.1.88:39281",
					deviceToken: "tok-new",
				}),
			);
		});
		expect(fetchMock).toHaveBeenCalledWith(
			"http://192.168.1.88:39281/mobile/pair",
			expect.objectContaining({ method: "POST" }),
		);
	});

	it("does not dual-write plaintext credentials to localStorage on native Capacitor platform", async () => {
		mocks.isNative = true;
		await saveMobileCredentials(
			{
				gatewayOrigin: "http://192.168.1.50:39281",
				deviceToken: "tok-secret",
				deviceName: "Drone Android",
			},
			true,
		);
		expect(mocks.prefs.get("drone.mobile.credentials.v1")).toContain("tok-secret");
		expect(localStorage.getItem("drone.mobile.credentials.v1")).toBeNull();
	});
});

describe("parsePairingInput scheme validation", () => {
	it("rejects malicious non-http(s) schemes and embedded credentials in parsePairingInput", () => {
		const malicious = [
			["javascript:alert(1)", "123456"],
			["javascript:1234/?pair=123456", ""],
			["javascript://example.com/%0aalert(1)?pair=123456", ""],
			["file:///etc/passwd?pair=123456", ""],
			["ftp://192.168.1.5:21/?pair=123456", ""],
			["data:text/html,<script>alert(1)</script>", "123456"],
			["https://user:pass@192.168.1.5:39281/?pair=123456", ""],
			["drone://evil?origin=http://192.168.1.5:39281&pair=123456", ""],
			["drone://pair?origin=file:///etc/passwd&pair=123456", ""],
			["drone://pair?origin=javascript:1234&pair=123456", ""],
		] as const;
		for (const [raw, otp] of malicious) {
			expect(parsePairingInput(raw, otp), `expected reject for ${raw}`).toBeNull();
		}
		expect(parsePairingInput("192.168.1.50:39281", "654321")).toEqual({
			origin: "http://192.168.1.50:39281",
			otp: "654321",
		});
		expect(parsePairingInput("drone://pair?origin=http://192.168.1.50:39281&pair=654321", "")).toEqual({
			origin: "http://192.168.1.50:39281",
			otp: "654321",
		});
	});
});
