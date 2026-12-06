import { createHash, randomBytes, randomInt, randomUUID, timingSafeEqual } from "node:crypto";
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type {
	MobileAccessMode,
	MobileLinkChannels,
	MobileLinkPrefsPatch,
	MobilePairedDevice,
} from "@drone/shared";

export interface StoredMobileDevice {
	id: string;
	name: string;
	platform: string;
	tokenHash: string;
	pairedAt: number;
	lastSeenAt: number;
}

export interface PersistedGatewayState {
	version: 1;
	enabled: boolean;
	port: number;
	accessMode: MobileAccessMode;
	channels: MobileLinkChannels;
	devices: StoredMobileDevice[];
}

export const DEFAULT_GATEWAY_PORT = 17321;

const DEFAULT_PERSISTED_STATE: PersistedGatewayState = {
	version: 1,
	enabled: true,
	port: DEFAULT_GATEWAY_PORT,
	accessMode: "collaborate",
	channels: {
		lan: true,
		tailscale: true,
		cloudflareTunnel: false,
	},
	devices: [],
};

/** 计算 256-bit 设备令牌的 SHA-256 十六进制摘要（磁盘绝不落明文）。 */
export function hashDeviceToken(token: string): string {
	return createHash("sha256").update(token, "utf8").digest("hex");
}

/** 恒定时间比较令牌与持久化摘要。 */
export function verifyDeviceTokenHash(token: string, expectedHex: string): boolean {
	if (!token || expectedHex.length !== 64) return false;
	const actual = Buffer.from(hashDeviceToken(token), "hex");
	const expected = Buffer.from(expectedHex, "hex");
	if (actual.length !== expected.length) return false;
	return timingSafeEqual(actual, expected);
}

function normalizeOtpInput(raw: string): string {
	return raw
		.trim()
		.toUpperCase()
		.replace(/^DRN-?/, "")
		.replaceAll(/[\s-]+/g, "");
}

/** 恒定时间比较一次性 6 位数字配对码（兼容空格、连字符与旧 DRN- 前缀），防止时间侧信道。 */
export function verifyOtpConstantTime(candidate: string, expected: string): boolean {
	const a = Buffer.from(normalizeOtpInput(candidate), "utf8");
	const b = Buffer.from(normalizeOtpInput(expected), "utf8");
	if (a.length === 0 || a.length !== b.length) return false;
	return timingSafeEqual(a, b);
}

/** 生成 CSPRNG 6 位纯数字一次性配对码（如 482915）。 */
export function generateGatewayOtp(): string {
	return randomInt(0, 1_000_000).toString().padStart(6, "0");
}

/** 签发 256-bit 随机设备令牌。 */
export function generateDeviceToken(): string {
	return randomBytes(32).toString("base64url");
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseStoredDevices(raw: unknown): StoredMobileDevice[] {
	if (!Array.isArray(raw)) return [];
	const result: StoredMobileDevice[] = [];
	for (const item of raw) {
		if (!isRecord(item)) continue;
		if (
			typeof item.id === "string" &&
			typeof item.name === "string" &&
			typeof item.platform === "string" &&
			typeof item.tokenHash === "string" &&
			item.tokenHash.length === 64 &&
			typeof item.pairedAt === "number" &&
			typeof item.lastSeenAt === "number"
		) {
			result.push({
				id: item.id,
				name: item.name,
				platform: item.platform,
				tokenHash: item.tokenHash,
				pairedAt: item.pairedAt,
				lastSeenAt: item.lastSeenAt,
			});
		}
	}
	return result;
}

function parsePersistedState(raw: string): PersistedGatewayState {
	try {
		const parsed: unknown = JSON.parse(raw);
		if (!isRecord(parsed)) return cloneDefaults();
		const ch = isRecord(parsed.channels) ? parsed.channels : {};
		const port =
			typeof parsed.port === "number" &&
			Number.isInteger(parsed.port) &&
			parsed.port > 0 &&
			parsed.port < 65536
				? parsed.port
				: DEFAULT_GATEWAY_PORT;
		const accessMode: MobileAccessMode =
			parsed.accessMode === "readonly" || parsed.accessMode === "collaborate"
				? parsed.accessMode
				: "collaborate";
		return {
			version: 1,
			enabled: typeof parsed.enabled === "boolean" ? parsed.enabled : true,
			port,
			accessMode,
			channels: {
				lan: typeof ch.lan === "boolean" ? ch.lan : true,
				tailscale: typeof ch.tailscale === "boolean" ? ch.tailscale : true,
				cloudflareTunnel: typeof ch.cloudflareTunnel === "boolean" ? ch.cloudflareTunnel : false,
			},
			devices: parseStoredDevices(parsed.devices),
		};
	} catch {
		return cloneDefaults();
	}
}

function cloneDefaults(): PersistedGatewayState {
	return {
		...DEFAULT_PERSISTED_STATE,
		channels: { ...DEFAULT_PERSISTED_STATE.channels },
		devices: [],
	};
}

export interface MobileGatewayStore {
	readonly filePath: string;
	load(): Promise<PersistedGatewayState>;
	getState(): PersistedGatewayState;
	updatePrefs(patch: MobileLinkPrefsPatch): Promise<PersistedGatewayState>;
	setPort(port: number): Promise<void>;
	registerDevice(input: { name: string; platform: string; now?: number }): Promise<{
		device: StoredMobileDevice;
		token: string;
	}>;
	authenticateToken(token: string, now?: number): StoredMobileDevice | null;
	touchDevice(deviceId: string, now?: number): Promise<void>;
	revokeDevice(deviceId: string): Promise<boolean>;
	listPublicDevices(connectedIds: ReadonlySet<string>): MobilePairedDevice[];
}

async function persistGatewayState(filePath: string, state: PersistedGatewayState): Promise<void> {
	const dir = dirname(filePath);
	await mkdir(dir, { recursive: true, mode: 0o700 });
	const tmpPath = `${filePath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
	const body = `${JSON.stringify(state, null, 2)}\n`;
	await writeFile(tmpPath, body, { encoding: "utf8", mode: 0o600 });
	await chmod(tmpPath, 0o600);
	await rename(tmpPath, filePath);
	await chmod(filePath, 0o600);
}

function createSerializedSaver(filePath: string, getState: () => PersistedGatewayState): () => Promise<void> {
	const queue: { tail: Promise<void> } = { tail: Promise.resolve() };
	return () => {
		const next = queue.tail.then(() => persistGatewayState(filePath, getState()));
		queue.tail = next.catch(() => undefined);
		return next;
	};
}

function toPublicDevice(d: StoredMobileDevice, connectedIds: ReadonlySet<string>): MobilePairedDevice {
	return {
		id: d.id,
		name: d.name,
		platform: d.platform,
		pairedAt: d.pairedAt,
		lastSeenAt: d.lastSeenAt,
		connected: connectedIds.has(d.id),
	};
}

function buildStoredDevice(name: string, platform: string, token: string, now: number): StoredMobileDevice {
	return {
		id: randomUUID(),
		name: name.trim().slice(0, 64) || "Mobile Device",
		platform: platform.trim().slice(0, 32) || "mobile",
		tokenHash: hashDeviceToken(token),
		pairedAt: now,
		lastSeenAt: now,
	};
}

export function createMobileGatewayStore(filePath: string): MobileGatewayStore {
	const holder: { state: PersistedGatewayState } = { state: cloneDefaults() };
	const save = createSerializedSaver(filePath, () => holder.state);

	return {
		filePath,
		async load() {
			try {
				holder.state = parsePersistedState(await readFile(filePath, "utf8"));
			} catch {
				holder.state = cloneDefaults();
				await save();
			}
			return holder.state;
		},
		getState: () => holder.state,
		async updatePrefs(patch) {
			holder.state = {
				...holder.state,
				enabled: patch.enabled ?? holder.state.enabled,
				accessMode: patch.accessMode ?? holder.state.accessMode,
				channels: { ...holder.state.channels, ...patch.channels },
			};
			await save();
			return holder.state;
		},
		async setPort(port) {
			if (holder.state.port === port) return;
			holder.state = { ...holder.state, port };
			await save();
		},
		async registerDevice({ name, platform, now = Date.now() }) {
			const token = generateDeviceToken();
			const device = buildStoredDevice(name, platform, token, now);
			holder.state = { ...holder.state, devices: [...holder.state.devices, device] };
			await save();
			return { device, token };
		},
		authenticateToken(token, now = Date.now()) {
			const match = holder.state.devices.find((d) => verifyDeviceTokenHash(token, d.tokenHash));
			if (!match) return null;
			match.lastSeenAt = now;
			return match;
		},
		async touchDevice(deviceId, now = Date.now()) {
			const target = holder.state.devices.find((d) => d.id === deviceId);
			if (!target) return;
			target.lastSeenAt = now;
			await save();
		},
		async revokeDevice(deviceId) {
			const before = holder.state.devices.length;
			holder.state = { ...holder.state, devices: holder.state.devices.filter((d) => d.id !== deviceId) };
			if (holder.state.devices.length === before) return false;
			await save();
			return true;
		},
		listPublicDevices: (connectedIds) => holder.state.devices.map((d) => toPublicDevice(d, connectedIds)),
	};
}
