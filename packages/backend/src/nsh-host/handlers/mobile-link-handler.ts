import { randomInt } from "node:crypto";
import { networkInterfaces } from "node:os";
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

interface MobileLinkPersisted {
	enabled: boolean;
	accessMode: MobileAccessMode;
	port: number;
	pairingCode: string;
	pairingExpiresAt: number;
	devices: MobileLinkDevice[];
}

function generatePairingCode(): string {
	return String(randomInt(100_000, 1_000_000));
}

function resolveGatewayOrigin(port: number): string {
	const ifaces = networkInterfaces();
	for (const entries of Object.values(ifaces)) {
		for (const info of entries ?? []) {
			if (info.family === "IPv4" && !info.internal && info.address) {
				return `http://${info.address}:${port}`;
			}
		}
	}
	return `http://127.0.0.1:${port}`;
}

function formatStatus(state: MobileLinkPersisted): MobileLinkStatus {
	const gatewayOrigin = resolveGatewayOrigin(state.port);
	const devices = state.devices.map((d) => ({ ...d }));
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
			return formatStatus(
				await store.update((old) => ({ ...old, devices: old.devices.filter((d) => d.id !== deviceId) })),
			);
		},
	};
}
