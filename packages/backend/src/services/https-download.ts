import { createHash } from "node:crypto";

/**
 * Bounded HTTPS download used by the "install from URL" paths (single SKILL.md, MCP manifest).
 * Every hop — including redirects — must stay on `https:` without embedded credentials, the body
 * is read with a hard byte limit, and the result carries the SHA-256 the user confirms against.
 */
export type HttpsDownloadFetcher = (
	url: string,
	init: { signal: AbortSignal; headers: Record<string, string>; redirect: "manual" },
) => Promise<Pick<Response, "ok" | "status" | "headers" | "body">>;

export interface HttpsDownloadOptions {
	readonly maxBytes: number;
	readonly accept: string;
	readonly timeoutMs?: number;
	readonly fetcher?: HttpsDownloadFetcher;
}

export interface HttpsDownload {
	/** The URL the caller asked for, normalized. */
	readonly url: string;
	/** The URL that actually served the bytes after redirects. */
	readonly finalUrl: string;
	readonly bytes: Buffer;
	readonly sha256: string;
}

const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 5;
const MAX_URL_LENGTH = 4096;

/** Parse a user-supplied download URL; only credential-free `https:` URLs are accepted. */
export function parseHttpsUrl(value: string, base?: URL): URL {
	const url = value.length <= MAX_URL_LENGTH ? URL.parse(value.trim(), base?.href) : null;
	if (url?.protocol !== "https:" || !url.hostname || url.username || url.password)
		throw new Error("Only https:// URLs without credentials can be downloaded");
	return url;
}

async function readLimited(body: ReadableStream<Uint8Array>, limit: number): Promise<Buffer> {
	const reader = body.getReader();
	const chunks: Uint8Array[] = [];
	let length = 0;
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) return Buffer.concat(chunks, length);
			length += value.byteLength;
			if (length > limit) {
				await reader.cancel().catch(() => undefined);
				throw new Error(`Download exceeds the ${limit}-byte limit`);
			}
			chunks.push(value);
		}
	} finally {
		reader.releaseLock();
	}
}

async function follow(start: URL, options: HttpsDownloadOptions, signal: AbortSignal) {
	const fetcher = options.fetcher ?? fetch;
	let url = start;
	for (let hop = 0; ; hop++) {
		const response = await fetcher(url.href, {
			signal,
			headers: { accept: options.accept },
			redirect: "manual",
		});
		if (!REDIRECTS.has(response.status)) {
			if (!response.ok) throw new Error(`Download failed with HTTP ${response.status}`);
			return { response, url };
		}
		const location = response.headers.get("location");
		await response.body?.cancel();
		if (!location || hop === MAX_REDIRECTS) throw new Error("Download redirect is invalid");
		url = parseHttpsUrl(location, url);
	}
}

export async function downloadHttps(value: string, options: HttpsDownloadOptions): Promise<HttpsDownload> {
	const start = parseHttpsUrl(value);
	const controller = new AbortController();
	const timeout = setTimeout(() => controller.abort(), options.timeoutMs ?? 15_000);
	try {
		const { response, url } = await follow(start, options, controller.signal);
		if (Number(response.headers.get("content-length")) > options.maxBytes)
			throw new Error(`Download exceeds the ${options.maxBytes}-byte limit`);
		if (!response.body) throw new Error("Download returned no content");
		const bytes = await readLimited(response.body, options.maxBytes);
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
	const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes).replace(/^\uFEFF/u, "");
	if (text.includes("\0")) throw new Error("Downloaded file is not text");
	return text;
}
