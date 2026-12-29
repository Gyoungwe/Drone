import { createConnection } from "node:net";
import { lazyStream } from "@earendil-works/pi-ai";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";

export const DEFAULT_LAN_CONNECT_TIMEOUT_MS = 1_500;
export const DEFAULT_LAN_COOLDOWN_MS = 30_000;
export const DEFAULT_LAN_REACHABLE_TTL_MS = 10_000;

export interface LanEndpointTarget {
	readonly key: string;
	readonly host: string;
	readonly port: number;
}

const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const IPV6_MAPPED_HEX_RE = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/;

function parseIpv4(host: string): readonly [number, number, number, number] | null {
	const match = IPV4_RE.exec(host);
	if (!match) return null;
	const a = Number.parseInt(match[1] ?? "", 10);
	const b = Number.parseInt(match[2] ?? "", 10);
	const c = Number.parseInt(match[3] ?? "", 10);
	const d = Number.parseInt(match[4] ?? "", 10);
	return a <= 255 && b <= 255 && c <= 255 && d <= 255 ? [a, b, c, d] : null;
}

function isRemoteLanIpv4([a, b]: readonly [number, number, number, number]): boolean {
	if (a === 10) return true; // RFC1918 10.0.0.0/8 (incl. EasyTier 10.126.126.*)
	if (a === 172 && b >= 16 && b <= 31) return true; // RFC1918 172.16.0.0/12
	if (a === 192 && b === 168) return true; // RFC1918 192.168.0.0/16
	if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10
	return false;
}

/**
 * Parses non-loopback LAN/RFC1918/EasyTier endpoints (e.g. `http://10.126.126.5:8080/v1`).
 * Excludes loopback (`127.0.0.1`, `localhost`, `::1`) which fails fast with ECONNREFUSED,
 * and public internet hosts.
 */
export function parseRemoteLanTarget(baseUrl?: string | null): LanEndpointTarget | null {
	if (typeof baseUrl !== "string" || !baseUrl.trim()) return null;
	let parsed: URL;
	try {
		parsed = new URL(baseUrl.trim());
	} catch {
		return null;
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
	const rawHost = parsed.hostname.toLowerCase();
	const port = parsed.port ? Number.parseInt(parsed.port, 10) : parsed.protocol === "https:" ? 443 : 80;
	if (!Number.isFinite(port) || port <= 0 || port > 65535) return null;
	let host = rawHost;
	let octets = parseIpv4(rawHost);
	if (!octets && rawHost.startsWith("[") && rawHost.endsWith("]")) {
		const inner = rawHost.slice(1, -1);
		if (inner.startsWith("::ffff:")) {
			const mapped = inner.slice("::ffff:".length);
			octets = parseIpv4(mapped);
			if (!octets) {
				const hex = IPV6_MAPPED_HEX_RE.exec(mapped);
				if (hex) {
					const hi = Number.parseInt(hex[1] ?? "", 16);
					const lo = Number.parseInt(hex[2] ?? "", 16);
					octets = [(hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff];
				}
			}
			if (octets) host = octets.join(".");
		}
	}
	if (!octets || !isRemoteLanIpv4(octets)) return null;
	return { key: `${host}:${port}`, host, port };
}

export type LanTcpProbe = (
	host: string,
	port: number,
	timeoutMs: number,
	signal?: AbortSignal,
) => Promise<void>;

export function defaultLanTcpProbe(
	host: string,
	port: number,
	timeoutMs: number,
	signal?: AbortSignal,
): Promise<void> {
	if (signal?.aborted) return Promise.reject(new Error(`LAN probe aborted for ${host}:${port}`));
	return new Promise<void>((resolve, reject) => {
		let settled = false;
		const socket = createConnection({ host, port });
		const finish = (error?: Error) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			if (onAbort) signal?.removeEventListener("abort", onAbort);
			socket.removeAllListeners();
			socket.destroy();
			if (error) reject(error);
			else resolve();
		};
		const onAbort = signal ? () => finish(new Error(`LAN probe aborted for ${host}:${port}`)) : undefined;
		const timer = setTimeout(
			() => finish(new Error(`LAN endpoint ${host}:${port} connect timed out after ${timeoutMs}ms`)),
			Math.max(50, timeoutMs),
		);
		timer.unref?.();
		if (onAbort) signal?.addEventListener("abort", onAbort, { once: true });
		socket.once("connect", () => finish());
		socket.once("error", (err) =>
			finish(new Error(`LAN endpoint ${host}:${port} unreachable: ${err.message}`)),
		);
	});
}

export interface LanEndpointGuardOptions {
	readonly connectTimeoutMs?: number;
	readonly cooldownMs?: number;
	readonly reachableTtlMs?: number;
	readonly now?: () => number;
	readonly probe?: LanTcpProbe;
}

/**
 * Coalesced short-timeout TCP reachability guard + circuit breaker for offline LAN hosts.
 * Prevents concurrent background callers (e.g. `FILL_CONCURRENCY = 4` brief fill or `pi-core`
 * summary calls) from piling up 75s `SYN_SENT` sockets against an unreachable LAN inference host.
 */
export class LanEndpointGuard {
	private readonly connectTimeoutMs: number;
	private readonly cooldownMs: number;
	private readonly reachableTtlMs: number;
	private readonly now: () => number;
	private readonly probe: LanTcpProbe;
	private readonly inFlight = new Map<string, Promise<void>>();
	private readonly reachableUntil = new Map<string, number>();
	private readonly cooldownUntil = new Map<string, { until: number; reason: string }>();

	constructor(options: LanEndpointGuardOptions = {}) {
		this.connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_LAN_CONNECT_TIMEOUT_MS;
		this.cooldownMs = options.cooldownMs ?? DEFAULT_LAN_COOLDOWN_MS;
		this.reachableTtlMs = options.reachableTtlMs ?? DEFAULT_LAN_REACHABLE_TTL_MS;
		this.now = options.now ?? (() => Date.now());
		this.probe = options.probe ?? defaultLanTcpProbe;
	}

	async assertReachable(baseUrl?: string | null, options?: { readonly signal?: AbortSignal }): Promise<void> {
		const target = parseRemoteLanTarget(baseUrl);
		if (!target) return;
		const ts = this.now();
		const cooldown = this.cooldownUntil.get(target.key);
		if (cooldown && ts < cooldown.until) {
			throw new Error(`LAN endpoint ${target.key} offline (cooldown): ${cooldown.reason}`);
		}
		if (cooldown) this.cooldownUntil.delete(target.key);
		const okUntil = this.reachableUntil.get(target.key);
		if (okUntil !== undefined && ts < okUntil) return;
		let pending = this.inFlight.get(target.key);
		if (!pending) {
			pending = this.probe(target.host, target.port, this.connectTimeoutMs)
				.then(() => {
					this.cooldownUntil.delete(target.key);
					this.reachableUntil.set(target.key, this.now() + this.reachableTtlMs);
				})
				.catch((error: unknown) => {
					const reason = error instanceof Error ? error.message : String(error);
					this.reachableUntil.delete(target.key);
					this.cooldownUntil.set(target.key, { until: this.now() + this.cooldownMs, reason });
					throw error;
				})
				.finally(() => {
					if (this.inFlight.get(target.key) === pending) this.inFlight.delete(target.key);
				});
			this.inFlight.set(target.key, pending);
		}
		if (!options?.signal) return pending;
		if (options.signal.aborted) throw new Error(`LAN probe aborted for ${target.key}`);
		let onAbort: (() => void) | undefined;
		const aborted = new Promise<never>((_resolve, reject) => {
			onAbort = () => reject(new Error(`LAN probe aborted for ${target.key}`));
			options.signal?.addEventListener("abort", onAbort, { once: true });
		});
		try {
			await Promise.race([pending, aborted]);
		} finally {
			if (onAbort) options.signal.removeEventListener("abort", onAbort);
		}
	}

	clear(): void {
		this.inFlight.clear();
		this.reachableUntil.clear();
		this.cooldownUntil.clear();
	}
}

export const defaultLanEndpointGuard = new LanEndpointGuard();

const guardedRuntimes = new WeakSet<object>();

/** Wraps `ModelRuntime.stream` & `streamSimple` (thus also `complete` & `completeSimple`) with `LanEndpointGuard`. */
export function installLanEndpointGuard(
	runtime: ModelRuntime,
	guard: LanEndpointGuard = defaultLanEndpointGuard,
): ModelRuntime {
	if (guardedRuntimes.has(runtime)) return runtime;
	guardedRuntimes.add(runtime);
	const origStream = runtime.stream.bind(runtime);
	const origStreamSimple = runtime.streamSimple.bind(runtime);
	runtime.stream = (model, context, options) => {
		const baseUrl = (model as { readonly baseUrl?: string }).baseUrl;
		if (!parseRemoteLanTarget(baseUrl)) return origStream(model, context, options);
		return lazyStream(
			model as Parameters<typeof lazyStream>[0],
			async () => {
				await guard.assertReachable(baseUrl, { signal: options?.signal });
				return origStream(model, context, options);
			},
			undefined,
			options?.signal,
		);
	};
	runtime.streamSimple = (model, context, options) => {
		const baseUrl = (model as { readonly baseUrl?: string }).baseUrl;
		if (!parseRemoteLanTarget(baseUrl)) return origStreamSimple(model, context, options);
		return lazyStream(
			model as Parameters<typeof lazyStream>[0],
			async () => {
				await guard.assertReachable(baseUrl, { signal: options?.signal });
				return origStreamSimple(model, context, options);
			},
			undefined,
			options?.signal,
		);
	};
	return runtime;
}
