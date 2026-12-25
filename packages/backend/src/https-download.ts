import { createHash } from "node:crypto";
import { stripBom } from "@gyoungwe/drone-contracts";

/**
 * Bounded HTTP(S) download & redirect primitives shared across skill-url, MCP manifest,
 * first-party release discovery, and provider model sync.
 */
export type BoundedResponse = Pick<Response, "ok"> &
	Partial<Pick<Response, "status" | "headers" | "body" | "text" | "arrayBuffer">>;

export type HttpsDownloadFetcher = (
	url: string,
	init: { signal: AbortSignal; headers: Record<string, string>; redirect: "manual"; method?: string },
) => Promise<BoundedResponse>;

export interface HttpsDownloadOptions {
	readonly maxBytes: number;
	readonly accept: string;
	readonly headers?: Record<string, string>;
	readonly timeoutMs?: number;
	readonly fetcher?: HttpsDownloadFetcher;
}

export interface HttpsDownload {
	readonly url: string;
	readonly finalUrl: string;
	readonly bytes: Buffer;
	readonly sha256: string;
}

export interface FollowRedirectsOptions {
	readonly fetcher?: HttpsDownloadFetcher;
	readonly headers: Record<string, string>;
	readonly signal: AbortSignal;
	readonly maxRedirects?: number;
	readonly method?: string;
	readonly beforeHop?: (url: URL, hop: number) => Promise<void> | void;
	readonly resolveHeaders?: (
		url: URL,
		hop: number,
		baseHeaders: Record<string, string>,
	) => Record<string, string>;
	readonly validateRedirect?: (location: string, currentUrl: URL) => URL;
	readonly missingLocationError?: () => Error;
	readonly tooManyRedirectsError?: () => Error;
}

export const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 5;
const MAX_URL_LENGTH = 4096;
const SENSITIVE_REDIRECT_HEADERS = new Set(["authorization", "cookie", "proxy-authorization", "x-api-key"]);

function stripSensitiveRedirectHeaders(headers: Record<string, string>): Record<string, string> {
	return Object.fromEntries(
		Object.entries(headers).filter(([key]) => !SENSITIVE_REDIRECT_HEADERS.has(key.toLowerCase())),
	);
}

/** Parse a user-supplied download URL; only credential-free `https:` URLs are accepted. */
export function parseHttpsUrl(value: string, base?: URL): URL {
	const url = value.length <= MAX_URL_LENGTH ? URL.parse(value.trim(), base?.href) : null;
	if (url?.protocol !== "https:" || !url.hostname || url.username || url.password)
		throw new Error("Only https:// URLs without credentials can be downloaded");
	return url;
}

/** Follow manual redirects up to `maxRedirects`, validating every hop via `validateRedirect`. */
export async function followRedirects(
	start: URL,
	options: FollowRedirectsOptions,
): Promise<{ response: BoundedResponse; url: URL }> {
	const fetcher = options.fetcher ?? (fetch as unknown as HttpsDownloadFetcher);
	const maxRedirects = options.maxRedirects ?? MAX_REDIRECTS;
	const validate = options.validateRedirect ?? ((loc: string, base: URL) => parseHttpsUrl(loc, base));
	let url = start;
	let crossedOrigin = false;
	for (let hop = 0; ; hop++) {
		options.signal.throwIfAborted();
		if (options.beforeHop) await options.beforeHop(url, hop);
		const hopBaseHeaders = crossedOrigin ? stripSensitiveRedirectHeaders(options.headers) : options.headers;
		const headers = options.resolveHeaders
			? options.resolveHeaders(url, hop, hopBaseHeaders)
			: hopBaseHeaders;
		const response = await fetcher(url.href, {
			...(options.method ? { method: options.method } : {}),
			signal: options.signal,
			headers,
			redirect: "manual",
		});
		if (!REDIRECT_STATUSES.has(response.status ?? 0)) return { response, url };
		const location = response.headers?.get("location")?.trim();
		await response.body?.cancel().catch(() => undefined);
		if (!location) {
			throw options.missingLocationError?.() ?? new Error("Download redirect is invalid");
		}
		if (hop === maxRedirects) {
			throw options.tooManyRedirectsError?.() ?? new Error("Download redirect is invalid");
		}
		const nextUrl = validate(location, url);
		if (nextUrl.origin !== url.origin) crossedOrigin = true;
		url = nextUrl;
	}
}

export interface ReadBoundedBytesOptions {
	readonly stallTimeoutMs?: number;
	readonly signal?: AbortSignal;
	readonly onProgress?: (loadedBytes: number, totalBytes: number | null) => void;
	readonly onStallTimeout?: () => Error;
}

type StreamReadResult = Awaited<ReturnType<ReadableStreamDefaultReader<Uint8Array>["read"]>>;

function readNextChunkBounded(
	reader: ReadableStreamDefaultReader<Uint8Array>,
	options?: ReadBoundedBytesOptions,
): Promise<StreamReadResult> {
	const stallMs =
		typeof options?.stallTimeoutMs === "number" && options.stallTimeoutMs > 0 ? options.stallTimeoutMs : 0;
	const signal = options?.signal;
	if (!stallMs && !signal) return reader.read();
	if (signal?.aborted) {
		return Promise.reject(
			signal.reason instanceof Error ? signal.reason : new DOMException("Aborted", "AbortError"),
		);
	}
	return new Promise<StreamReadResult>((resolve, reject) => {
		let settled = false;
		let stallTimer: ReturnType<typeof setTimeout> | null = null;
		const cleanup = () => {
			if (stallTimer !== null) clearTimeout(stallTimer);
			signal?.removeEventListener("abort", onAbort);
		};
		const fail = (err: unknown) => {
			if (settled) return;
			settled = true;
			cleanup();
			void reader.cancel().catch(() => undefined);
			reject(err);
		};
		const onAbort = () => {
			fail(signal?.reason instanceof Error ? signal.reason : new DOMException("Aborted", "AbortError"));
		};
		if (signal) signal.addEventListener("abort", onAbort, { once: true });
		if (stallMs > 0) {
			stallTimer = setTimeout(() => {
				fail(options?.onStallTimeout?.() ?? new Error(`Download stalled after ${stallMs}ms`));
			}, stallMs);
			stallTimer.unref?.();
		}
		reader.read().then(
			(chunk) => {
				if (settled) return;
				settled = true;
				cleanup();
				resolve(chunk);
			},
			(err: unknown) => fail(err),
		);
	});
}

/** Read a response body with a strict byte ceiling, supporting stall timeouts, AbortSignal, and byte progress. */
export async function readBoundedBytes(
	response: BoundedResponse,
	maxBytes: number,
	onOverflow: () => Error = () => new Error(`Download exceeds the ${maxBytes}-byte limit`),
	options?: ReadBoundedBytesOptions,
): Promise<Buffer> {
	const declared = Number(response.headers?.get("content-length") ?? "0");
	const totalBytes = Number.isFinite(declared) && declared > 0 ? declared : null;
	if (Number.isFinite(declared) && declared > maxBytes) {
		await response.body?.cancel().catch(() => undefined);
		throw onOverflow();
	}
	if (options?.signal?.aborted) {
		await response.body?.cancel().catch(() => undefined);
		throw options.signal.reason instanceof Error
			? options.signal.reason
			: new DOMException("Aborted", "AbortError");
	}
	if (response.body) {
		const reader = response.body.getReader();
		const chunks: Uint8Array[] = [];
		let length = 0;
		try {
			for (;;) {
				const { done, value } = await readNextChunkBounded(reader, options);
				if (done) return Buffer.concat(chunks, length);
				length += value.byteLength;
				if (length > maxBytes) {
					await reader.cancel().catch(() => undefined);
					throw onOverflow();
				}
				chunks.push(value);
				options?.onProgress?.(length, totalBytes);
			}
		} finally {
			reader.releaseLock();
		}
	}
	if (response.arrayBuffer) {
		const bytes = await response.arrayBuffer();
		if (bytes.byteLength > maxBytes) throw onOverflow();
		const buf = Buffer.from(bytes);
		options?.onProgress?.(buf.byteLength, totalBytes ?? buf.byteLength);
		return buf;
	}
	if (response.text) {
		const text = await response.text();
		const buf = Buffer.from(text, "utf8");
		if (buf.byteLength > maxBytes) throw onOverflow();
		options?.onProgress?.(buf.byteLength, totalBytes ?? buf.byteLength);
		return buf;
	}
	throw new Error("Download returned no content");
}

export async function downloadHttps(value: string, options: HttpsDownloadOptions): Promise<HttpsDownload> {
	const start = parseHttpsUrl(value);
	const controller = new AbortController();
	const timeout = setTimeout(() => controller.abort(), options.timeoutMs ?? 15_000);
	try {
		const { response, url } = await followRedirects(start, {
			fetcher: options.fetcher,
			headers: { accept: options.accept, ...options.headers },
			signal: controller.signal,
		});
		if (!response.ok) {
			await response.body?.cancel().catch(() => undefined);
			throw new Error(`Download failed with HTTP ${response.status ?? 0}`);
		}
		if (!response.body) throw new Error("Download returned no content");
		const bytes = await readBoundedBytes(response, options.maxBytes);
		const sha256 = createHash("sha256").update(bytes).digest("hex");
		return { url: start.href, finalUrl: url.href, bytes, sha256 };
	} catch (error) {
		if (controller.signal.aborted) throw new Error("Download timed out");
		throw error;
	} finally {
		clearTimeout(timeout);
	}
}

/** Decode downloaded bytes as strict UTF-8 text (manifests and SKILL.md are text, never binary). */
export function decodeUtf8Text(bytes: Buffer): string {
	const text = stripBom(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
	if (text.includes("\0")) throw new Error("Downloaded file is not text");
	return text;
}
