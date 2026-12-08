import { App } from "@capacitor/app";
import { Capacitor } from "@capacitor/core";
import { createPiClient, type PiApi } from "@drone/shared";
import { useCallback, useEffect, useRef, useState } from "react";
import { AppErrorBoundary } from "../components/AppErrorBoundary";
import { initUiStateStores } from "../stores/desktop-prefs";
import { useHandoffAttentionStore } from "../stores/handoff-attention";
import { resetResearchSkillUpdateStore } from "../stores/research-skill-update";
import { resetUpdateStore } from "../stores/update";
import { AppV2 } from "../v2/AppV2";
import { useMobileLinkPrefs } from "../v2/settings/mobile-link-prefs";
import { clearMobileCredentials, type MobileCredentials } from "./device-credentials";
import { MobilePairingGate } from "./MobilePairingGate";
import { createMobileWsTransport, type MobileWsTransport } from "./ws-ipc-transport";

function setWindowPi(api: PiApi | undefined): void {
	if (api) Reflect.set(window, "pi", api);
	else Reflect.deleteProperty(window, "pi");
}

function resetMobileEventStores(): void {
	resetUpdateStore();
	resetResearchSkillUpdateStore();
	useHandoffAttentionStore.getState().reset();
}

function useNativeBackButton(): void {
	useEffect(() => {
		if (!Capacitor.isNativePlatform()) return;
		let disposed = false;
		let removeListener: (() => void) | undefined;
		void App.addListener("backButton", ({ canGoBack }) => {
			if (canGoBack) window.history.back();
			else void App.minimizeApp();
		})
			.then((handle) => {
				if (disposed) {
					void handle.remove();
					return;
				}
				removeListener = () => {
					void handle.remove();
				};
			})
			.catch(() => undefined);
		return () => {
			disposed = true;
			removeListener?.();
		};
	}, []);
}

/** 移动端无 Electron preload 时的根挂载容器：配对门禁 → WebSocket 注入 window.pi → 启动 AppV2。 */
export function MobileBootstrapHost() {
	const [ready, setReady] = useState(false);
	const [notice, setNotice] = useState<string | null>(null);
	const transportRef = useRef<MobileWsTransport | null>(null);

	useNativeBackButton();

	useEffect(() => {
		return () => {
			transportRef.current?.disconnect();
			transportRef.current = null;
			resetMobileEventStores();
		};
	}, []);

	const handlePaired = useCallback(async (credentials: MobileCredentials) => {
		transportRef.current?.disconnect();
		resetMobileEventStores();
		const transport = createMobileWsTransport({
			gatewayOrigin: credentials.gatewayOrigin,
			deviceToken: credentials.deviceToken,
			onAccessModeChanged: (mode) => {
				useMobileLinkPrefs.getState().setAccessMode(mode);
			},
			onAuthRevoked: () => {
				void clearMobileCredentials();
				transportRef.current?.disconnect();
				transportRef.current = null;
				resetMobileEventStores();
				setWindowPi(undefined);
				setNotice(
					"设备授权已被桌面端吊销，请重新扫描二维码配对 / Device authorization revoked, scan QR again",
				);
				setReady(false);
			},
		});
		transportRef.current = transport;
		let welcome: { deviceId: string; accessMode: "collaborate" | "readonly" };
		try {
			welcome = await transport.connect();
		} catch (error) {
			transport.disconnect();
			transportRef.current = null;
			throw error;
		}
		useMobileLinkPrefs.getState().setAccessMode(welcome.accessMode);
		const initialPi = createPiClient(transport, "unknown");
		setWindowPi(initialPi);
		const hostPlatform = await initialPi
			.getAppInfo()
			.then((info) => info.platform)
			.catch(() => "unknown");
		if (hostPlatform && hostPlatform !== "unknown") {
			setWindowPi(createPiClient(transport, hostPlatform));
		}
		await initUiStateStores().catch(() => undefined);
		setNotice(null);
		setReady(true);
	}, []);

	if (!ready) {
		return <MobilePairingGate initialNotice={notice} onPaired={handlePaired} />;
	}

	return (
		<AppErrorBoundary>
			<AppV2 />
		</AppErrorBoundary>
	);
}
