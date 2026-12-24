import { randomInt } from "node:crypto";
import { type NetworkInterfaceInfo, networkInterfaces } from "node:os";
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
import { resolveTrustedReadOnlyOwningRoot } from "./workspace-vault-roots";

const DEFAULT_GATEWAY_PORT = 8787;
const PAIRING_TTL_MS = 10 * 60 * 1000;
const DEVICE_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const VPN_IFACE_RE = /^(utun|tun|tap|wg|tailscale|easytier)/i;
const LAN_IFACE_RE = /^(en|eth|wlan|wi-fi)/i;

const gateways = new WeakMap<NshHostContext, MobileGatewayServer>();

function generatePairingCode(): string {
	return String(randomInt(100_000, 1_000_000));
}

function parseIpv4(address: string): readonly [number, number, number, number] | null {
	const parts = address.split(".");
	if (parts.length !== 4) return null;
	const a = Number(parts[0]);
	const b = Number(parts[1]);
	const c = Number(parts[2]);
	const d = Number(parts[3]);
	if ([a, b, c, d].some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
	return [a, b, c, d];
}

function isCgnatIpv4(octets: readonly [number, number, number, number]): boolean {
	return octets[0] === 100 && octets[1] >= 64 && octets[1] <= 127;
}

function isLinkLocalIpv4(octets: readonly [number, number, number, number]): boolean {
	return octets[0] === 169 && octets[1] === 254;
}

function isProxyFakeIpv4(octets: readonly [number, number, number, number]): boolean {
	return octets[0] === 198 && (octets[1] === 18 || octets[1] === 19);
}

function isPrivateMeshIpv4(octets: readonly [number, number, number, number]): boolean {
	const [a, b] = octets;
	return a === 10 || isCgnatIpv4(octets) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

export function scoreGatewayInterfaceAddress(ifaceName: string, address: string): number {
	const octets = parseIpv4(address);
	if (!octets || isLinkLocalIpv4(octets) || isProxyFakeIpv4(octets)) return -1;
	const isPrivate = isPrivateMeshIpv4(octets);
	if (VPN_IFACE_RE.test(ifaceName)) {
		if (!isPrivate) return 10;
		return octets[0] === 10 || isCgnatIpv4(octets) ? 100 : 95;
	}
	if (isPrivate) {
		if (isCgnatIpv4(octets)) return 85;
		if (ifaceName === "en0") return 70;
		if (LAN_IFACE_RE.test(ifaceName)) return 60;
		return 50;
	}
	return 10;
}

export function resolveGatewayOrigin(
	port: number,
	ifaces: NodeJS.Dict<NetworkInterfaceInfo[]> = networkInterfaces(),
): string {
	let bestAddr = "";
	let bestScore = -1;
	for (const [name, entries] of Object.entries(ifaces)) {
		for (const info of entries ?? []) {
			if (info.family !== "IPv4" || info.internal || !info.address) continue;
			const score = scoreGatewayInterfaceAddress(name, info.address);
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
		resolveOwningRoot: (rawPath, rawCwd) => resolveTrustedReadOnlyOwningRoot(ctx, rawPath, rawCwd),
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
