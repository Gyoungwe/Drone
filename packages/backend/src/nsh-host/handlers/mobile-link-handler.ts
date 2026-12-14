import { randomInt } from "node:crypto";
import { networkInterfaces } from "node:os";
import type { MobileLinkPersisted, MobilePersistedDevice } from "../mobile-gateway/policy";
import { MobileGatewayServer } from "../mobile-gateway/server";
import { privateState } from "../state";
import {
	type MobileAccessMode,
	type MobileLinkDevice,
	type MobileLinkStatus,
	type NshHostContext,
	NshHostError,
	type RpcHandler,
} from "../types";

const DEFAULT_GATEWAY_PORT = 8787;
const PAIRING_TTL_MS = 10 * 60 * 1000;
const DEVICE_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const VPN_IFACE_RE = /^(utun|tun|tap|wg|tailscale|easytier)/i;
const LAN_IFACE_RE = /^(en|eth|wlan|wi-fi)/i;

const gateways = new WeakMap<NshHostContext, MobileGatewayServer>();

function generatePairingCode(): string {
	return String(randomInt(100_000, 1_000_000));
}

function isTailscaleIpv4(address: string): boolean {
	const parts = address.split(".").map(Number);
	const [a, b] = parts;
	return parts.length === 4 && a === 100 && b !== undefined && b >= 64 && b <= 127;
}

function isLinkLocalIpv4(address: string): boolean {
	return address.startsWith("169.254.");
}

function scoreInterfaceAddress(ifaceName: string, address: string): number {
	if (isLinkLocalIpv4(address)) return 0;
	if (VPN_IFACE_RE.test(ifaceName)) {
		if (address.startsWith("20.") || isTailscaleIpv4(address)) return 100;
		return 90;
	}
	if (isTailscaleIpv4(address)) return 85;
	if (ifaceName === "en0") return 70;
	if (LAN_IFACE_RE.test(ifaceName)) return 60;
	return 50;
}

export function resolveGatewayOrigin(port: number): string {
	const ifaces = networkInterfaces();
	let bestAddr = "";
	let bestScore = -1;
	for (const [name, entries] of Object.entries(ifaces)) {
		for (const info of entries ?? []) {
			if (info.family !== "IPv4" || info.internal || !info.address) continue;
			const score = scoreInterfaceAddress(name, info.address);
			if (score > bestScore) {
				bestScore = score;
				bestAddr = info.address;
			}
		}
	}
	return `http://${bestAddr || "127.0.0.1"}:${port}`;
}

function toPublicDevice(device: MobilePersistedDevice): MobileLinkDevice {
	return {
		id: device.id,
		name: device.name,
		...(device.lastSeenAt ? { lastSeenAt: device.lastSeenAt } : {}),
		online: Boolean(device.online),
	};
}

function formatStatus(state: MobileLinkPersisted): MobileLinkStatus {
	const gatewayOrigin = resolveGatewayOrigin(state.port);
	const devices = state.devices.map(toPublicDevice);
	const connectedDevices = devices.filter((d) => d.online).length;
	const hasValidCode = state.enabled && Boolean(state.pairingCode) && state.pairingExpiresAt > Date.now();
	const pairingCode = hasValidCode ? state.pairingCode : undefined;
	const pairingUrl = pairingCode ? `${gatewayOrigin}/pair?code=${pairingCode}` : undefined;
	return {
		enabled: state.enabled,
		connectedDevices,
		accessMode: state.accessMode,
		gatewayOrigin,
		...(pairingCode ? { pairingCode, pairingUrl } : {}),
		devices,
	};
}

function parsePrefsPatch(rawPatch: unknown): { enabled?: boolean; accessMode?: MobileAccessMode } {
	if (!rawPatch || typeof rawPatch !== "object" || Array.isArray(rawPatch)) {
		throw new NshHostError("INVALID_ARGS", "Expected mobile link preferences object");
	}
	const patch = rawPatch as { enabled?: unknown; accessMode?: unknown };
	if (patch.enabled !== undefined && typeof patch.enabled !== "boolean") {
		throw new NshHostError("INVALID_ARGS", "Expected boolean enabled");
	}
	if (
		patch.accessMode !== undefined &&
		patch.accessMode !== "readonly" &&
		patch.accessMode !== "collaborate"
	) {
		throw new NshHostError("INVALID_ARGS", "Invalid mobile access mode");
	}
	return {
		...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
		...(patch.accessMode !== undefined ? { accessMode: patch.accessMode } : {}),
	};
}

function createMobileLinkStore(ctx: NshHostContext) {
	return privateState<MobileLinkPersisted>(ctx, "mobile-link", () => ({
		enabled: false,
		accessMode: "readonly",
		port: DEFAULT_GATEWAY_PORT,
		pairingCode: "",
		pairingExpiresAt: 0,
		devices: [],
	}));
}

function isTestRuntime(): boolean {
	return process.env.NODE_ENV === "test" || Boolean(process.env.VITEST);
}

function getOrCreateGateway(
	ctx: NshHostContext,
	store: ReturnType<typeof createMobileLinkStore>,
): MobileGatewayServer | null {
	if (!ctx.invokeRpc) return null;
	const existing = gateways.get(ctx);
	if (existing) return existing;
	const testEnv = isTestRuntime();
	const gateway = new MobileGatewayServer({
		store,
		invokeRpc: ctx.invokeRpc,
		subscribeEvents: ctx.subscribeEvents,
		host: testEnv ? "127.0.0.1" : "0.0.0.0",
		...(testEnv ? { portOverride: 0 } : {}),
		onError: (msg) => {
			process.stderr.write(`${msg}\n`);
		},
	});
	gateways.set(ctx, gateway);
	ctx.onClose?.(() => {
		void gateway.close();
	});
	return gateway;
}

export async function syncMobileGatewayOnBoot(ctx: NshHostContext): Promise<void> {
	if (isTestRuntime() || !ctx.invokeRpc) return;
	const store = createMobileLinkStore(ctx);
	const state = await store.read();
	if (!state.enabled) return;
	const gateway = getOrCreateGateway(ctx, store);
	await gateway?.sync(state);
}

export function mobileLinkHandlers(ctx: NshHostContext): Record<string, RpcHandler> {
	const store = createMobileLinkStore(ctx);

	const ensurePairing = async (state: MobileLinkPersisted) =>
		state.enabled && (!state.pairingCode || state.pairingExpiresAt <= Date.now())
			? store.update((old) => ({
					...old,
					pairingCode: generatePairingCode(),
					pairingExpiresAt: Date.now() + PAIRING_TTL_MS,
				}))
			: state;

	return {
		"settings.mobileLinkStatus": async (): Promise<MobileLinkStatus> =>
			formatStatus(await ensurePairing(await store.read())),

		"settings.setMobileLinkPrefs": async (rawPatch): Promise<MobileLinkStatus> => {
			const patch = parsePrefsPatch(rawPatch);
			const prev = await store.read();
			const nextEnabled = patch.enabled ?? prev.enabled;
			const nextMode = patch.accessMode ?? prev.accessMode;
			const needCode = nextEnabled && (!prev.pairingCode || prev.pairingExpiresAt <= Date.now());
			const updated = await store.update((old) => ({
				...old,
				enabled: nextEnabled,
				accessMode: nextMode,
				...(!nextEnabled
					? { pairingCode: "", pairingExpiresAt: 0 }
					: needCode
						? { pairingCode: generatePairingCode(), pairingExpiresAt: Date.now() + PAIRING_TTL_MS }
						: {}),
			}));
			const gateway = getOrCreateGateway(ctx, store);
			await gateway?.sync(updated);
			if (nextMode !== prev.accessMode) ctx.emitEvent({ type: "access_mode", mode: nextMode });
			return formatStatus(updated);
		},

		"settings.rotateMobilePairing": async (): Promise<MobileLinkStatus> => {
			const prev = await store.read();
			if (!prev.enabled) {
				throw new NshHostError("INVALID_STATE", "Mobile link must be enabled before rotating pairing code");
			}
			return formatStatus(
				await store.update((old) => ({
					...old,
					pairingCode: generatePairingCode(),
					pairingExpiresAt: Date.now() + PAIRING_TTL_MS,
				})),
			);
		},

		"settings.revokeMobileDevice": async (rawDeviceId): Promise<MobileLinkStatus> => {
			if (
				typeof rawDeviceId !== "string" ||
				!DEVICE_ID_RE.test(rawDeviceId) ||
				Object.hasOwn(Object.prototype, rawDeviceId)
			) {
				throw new NshHostError("INVALID_ARGS", "Invalid device ID");
			}
			const deviceId = rawDeviceId;
			const prev = await store.read();
			if (!prev.devices.some((d) => d.id === deviceId)) {
				throw new NshHostError("NOT_FOUND", `Unknown mobile device: ${deviceId}`);
			}
			const updated = await store.update((old) => ({
				...old,
				devices: old.devices.filter((d) => d.id !== deviceId),
			}));
			const gateway = getOrCreateGateway(ctx, store);
			gateway?.disconnectDevice(deviceId);
			await gateway?.sync(updated);
			return formatStatus(updated);
		},
	};
}
