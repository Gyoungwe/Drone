import { randomBytes, webcrypto } from "node:crypto";
import { chmod, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { dirname, join } from "node:path";
import { buildPushPayload, type PushSubscription } from "@block65/webcrypto-web-push";
import type { MobilePushNotification } from "./push-events";
import {
	isRecord,
	isValidPushKeys,
	isValidVapidKeys,
	routeWebPushHttp,
	type SubscribeInput,
	type SubscribeResult,
	validatePushEndpoint,
} from "./web-push-http";

export { validatePushEndpoint } from "./web-push-http";

const VAPID_SUBJECT = "https://github.com/Gyoungwe/Drone";
const MAX_SUBSCRIPTIONS_PER_DEVICE = 4;
const PUSH_TTL_SECONDS = 300;
const PUSH_FETCH_TIMEOUT_MS = 10_000;

export interface StoredPushSubscription {
	deviceId: string;
	endpoint: string;
	keys: {
		p256dh: string;
		auth: string;
	};
	createdAt: number;
}

interface StoredVapidKeys {
	publicKey: string;
	privateKey: string;
	subject: string;
}

interface PersistedWebPushState {
	version: 1;
	vapid: StoredVapidKeys;
	subscriptions: StoredPushSubscription[];
}

export interface SendPushSummary {
	sent: number;
	failed: number;
	removed: number;
}

export interface MobileWebPushOptions {
	storePath: string;
	fetchImpl?: typeof fetch;
	now?: () => number;
}

export interface MobileWebPushService {
	readonly filePath: string;
	init(): Promise<void>;
	getPublicKey(): string;
	listSubscriptions(): readonly StoredPushSubscription[];
	subscribe(deviceId: string, input: SubscribeInput): Promise<SubscribeResult>;
	unsubscribe(deviceId: string, endpoint: string): Promise<boolean>;
	removeDeviceSubscriptions(deviceId: string): Promise<number>;
	sendPushToAll(notification: MobilePushNotification): Promise<SendPushSummary>;
	handleHttpRoute(
		req: IncomingMessage,
		res: ServerResponse,
		pathname: string,
		deviceId: string,
	): Promise<void>;
}

async function generateVapidKeys(): Promise<StoredVapidKeys> {
	const pair = await webcrypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
		"sign",
		"verify",
	]);
	const rawPub = new Uint8Array(await webcrypto.subtle.exportKey("raw", pair.publicKey));
	const jwkPriv = await webcrypto.subtle.exportKey("jwk", pair.privateKey);
	if (!jwkPriv.d) throw new Error("Failed to export VAPID private key");
	return {
		publicKey: Buffer.from(rawPub).toString("base64url"),
		privateKey: jwkPriv.d,
		subject: VAPID_SUBJECT,
	};
}

async function persistWebPushState(filePath: string, state: PersistedWebPushState): Promise<void> {
	await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
	const tmpPath = `${filePath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
	try {
		await writeFile(tmpPath, `${JSON.stringify(state, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
		await chmod(tmpPath, 0o600);
		await rename(tmpPath, filePath);
		await chmod(filePath, 0o600);
	} catch (error) {
		await unlink(tmpPath).catch(() => undefined);
		throw error;
	}
}

function parseSubscriptions(raw: unknown): StoredPushSubscription[] {
	if (!Array.isArray(raw)) return [];
	const out: StoredPushSubscription[] = [];
	for (const item of raw) {
		if (!isRecord(item) || !isRecord(item.keys)) continue;
		const endpoint = typeof item.endpoint === "string" ? validatePushEndpoint(item.endpoint) : null;
		if (
			endpoint &&
			typeof item.deviceId === "string" &&
			item.deviceId.length > 0 &&
			typeof item.keys.p256dh === "string" &&
			typeof item.keys.auth === "string" &&
			isValidPushKeys(item.keys.p256dh, item.keys.auth) &&
			typeof item.createdAt === "number"
		) {
			out.push({
				deviceId: item.deviceId,
				endpoint,
				keys: { p256dh: item.keys.p256dh, auth: item.keys.auth },
				createdAt: item.createdAt,
			});
		}
	}
	return out;
}

function parsePersistedState(raw: string): PersistedWebPushState | null {
	try {
		const parsed: unknown = JSON.parse(raw);
		if (!isRecord(parsed) || !isRecord(parsed.vapid)) return null;
		if (
			typeof parsed.vapid.publicKey !== "string" ||
			typeof parsed.vapid.privateKey !== "string" ||
			!isValidVapidKeys(parsed.vapid.publicKey, parsed.vapid.privateKey)
		) {
			return null;
		}
		return {
			version: 1,
			vapid: {
				publicKey: parsed.vapid.publicKey,
				privateKey: parsed.vapid.privateKey,
				subject:
					typeof parsed.vapid.subject === "string" && parsed.vapid.subject
						? parsed.vapid.subject
						: VAPID_SUBJECT,
			},
			subscriptions: parseSubscriptions(parsed.subscriptions),
		};
	} catch {
		return null;
	}
}

function upsertDeviceSubscription(
	state: PersistedWebPushState,
	deviceId: string,
	input: SubscribeInput,
	now: number,
): SubscribeResult {
	const endpoint = validatePushEndpoint(input.endpoint);
	if (!endpoint) return { ok: false, status: 400, error: "invalid_push_endpoint" };
	if (!isValidPushKeys(input.keys.p256dh, input.keys.auth)) {
		return { ok: false, status: 400, error: "invalid_push_keys" };
	}
	const existing = state.subscriptions.find((s) => s.endpoint === endpoint);
	if (existing && existing.deviceId !== deviceId) {
		return { ok: false, status: 403, error: "endpoint_owned_by_other_device" };
	}
	const others = state.subscriptions.filter((s) => s.deviceId !== deviceId);
	const sameDevice = state.subscriptions
		.filter((s) => s.deviceId === deviceId && s.endpoint !== endpoint)
		.slice(-(MAX_SUBSCRIPTIONS_PER_DEVICE - 1));
	sameDevice.push({
		deviceId,
		endpoint,
		keys: { p256dh: input.keys.p256dh, auth: input.keys.auth },
		createdAt: now,
	});
	state.subscriptions = [...others, ...sameDevice];
	return { ok: true };
}

async function deliverPushBatch(
	state: PersistedWebPushState,
	notification: MobilePushNotification,
	fetchImpl: typeof fetch,
): Promise<{ sent: number; failed: number; staleEndpoints: Set<string> }> {
	const staleEndpoints = new Set<string>();
	let sent = 0;
	let failed = 0;
	for (const sub of [...state.subscriptions]) {
		const pushSub: PushSubscription = { endpoint: sub.endpoint, expirationTime: null, keys: sub.keys };
		try {
			const payload = await buildPushPayload(
				{
					data: {
						tag: notification.tag,
						title: notification.title,
						body: notification.body,
						url: notification.url,
					},
					options: { ttl: PUSH_TTL_SECONDS, topic: notification.tag.slice(0, 32), urgency: "normal" },
				},
				pushSub,
				state.vapid,
			);
			const response = await fetchImpl(sub.endpoint, {
				method: payload.method,
				headers: payload.headers,
				body: payload.body,
				redirect: "manual",
				signal: AbortSignal.timeout(PUSH_FETCH_TIMEOUT_MS),
			});
			if (response.status === 404 || response.status === 410) {
				staleEndpoints.add(sub.endpoint);
				failed += 1;
			} else if (response.ok) {
				sent += 1;
			} else {
				failed += 1;
			}
		} catch {
			failed += 1;
		}
	}
	return { sent, failed, staleEndpoints };
}

function createPushStateManager(filePath: string) {
	const holder: {
		state: PersistedWebPushState | null;
		loading: Promise<PersistedWebPushState> | null;
		queue: Promise<void>;
	} = {
		state: null,
		loading: null,
		queue: Promise.resolve(),
	};
	const save = (): Promise<void> => {
		const next = holder.queue.then(async () => {
			if (holder.state) await persistWebPushState(filePath, holder.state);
		});
		holder.queue = next.catch(() => undefined);
		return next;
	};
	const loadOrCreate = async (): Promise<PersistedWebPushState> => {
		try {
			const loaded = parsePersistedState(await readFile(filePath, "utf8"));
			if (loaded) {
				holder.state = loaded;
				await chmod(filePath, 0o600).catch(() => undefined);
				return loaded;
			}
		} catch {
			// First run or unreadable store: generate fresh VAPID keypair
		}
		const created: PersistedWebPushState = {
			version: 1,
			vapid: await generateVapidKeys(),
			subscriptions: [],
		};
		holder.state = created;
		await save();
		return created;
	};
	const ensure = (): Promise<PersistedWebPushState> => {
		if (holder.state) return Promise.resolve(holder.state);
		if (!holder.loading) {
			holder.loading = loadOrCreate().finally(() => {
				holder.loading = null;
			});
		}
		return holder.loading;
	};
	return { holder, save, ensure };
}

/** 创建主进程 Mobile Web Push 服务（MIT @block65/webcrypto-web-push + 0o600 VAPID 持久化 + SSRF 隔离）。 */
export function createMobileWebPushService(options: MobileWebPushOptions): MobileWebPushService {
	const filePath = join(dirname(options.storePath), "mobile-web-push.json");
	const fetchImpl = options.fetchImpl ?? fetch;
	const nowFn = options.now ?? (() => Date.now());
	const mgr = createPushStateManager(filePath);

	const subscribe = async (deviceId: string, input: SubscribeInput): Promise<SubscribeResult> => {
		const state = await mgr.ensure();
		const res = upsertDeviceSubscription(state, deviceId, input, nowFn());
		if (res.ok) await mgr.save();
		return res;
	};
	const unsubscribe = async (deviceId: string, endpoint: string): Promise<boolean> => {
		const state = await mgr.ensure();
		const normalized = validatePushEndpoint(endpoint) ?? endpoint;
		const before = state.subscriptions.length;
		state.subscriptions = state.subscriptions.filter(
			(s) => !(s.deviceId === deviceId && s.endpoint === normalized),
		);
		if (state.subscriptions.length === before) return false;
		await mgr.save();
		return true;
	};
	return {
		filePath,
		init: async () => void (await mgr.ensure()),
		getPublicKey: () => mgr.holder.state?.vapid.publicKey ?? "",
		listSubscriptions: () => mgr.holder.state?.subscriptions ?? [],
		subscribe,
		unsubscribe,
		async removeDeviceSubscriptions(deviceId) {
			const state = await mgr.ensure();
			const before = state.subscriptions.length;
			state.subscriptions = state.subscriptions.filter((s) => s.deviceId !== deviceId);
			const removed = before - state.subscriptions.length;
			if (removed > 0) await mgr.save();
			return removed;
		},
		async sendPushToAll(notification) {
			const state = await mgr.ensure();
			if (state.subscriptions.length === 0) return { sent: 0, failed: 0, removed: 0 };
			const { sent, failed, staleEndpoints } = await deliverPushBatch(state, notification, fetchImpl);
			if (staleEndpoints.size > 0) {
				state.subscriptions = state.subscriptions.filter((s) => !staleEndpoints.has(s.endpoint));
				await mgr.save();
			}
			return { sent, failed, removed: staleEndpoints.size };
		},
		handleHttpRoute: (req, res, pathname, deviceId) =>
			routeWebPushHttp(
				{ getPublicKeyAsync: async () => (await mgr.ensure()).vapid.publicKey, subscribe, unsubscribe },
				req,
				res,
				pathname,
				deviceId,
			),
	};
}
