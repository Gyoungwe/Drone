import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { constants, realpathSync } from "node:fs";
import { open } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { basename, dirname, extname, isAbsolute, relative, resolve, sep } from "node:path";
import { pipeline } from "node:stream/promises";

const canonical = realpathSync.native ?? realpathSync;
const ASSET_PREFIX = "/api/mobile-asset/";
const ASSET_TTL_MS = 15 * 60 * 1000;
const MAX_PREVIEW_BYTES = 25 * 1024 * 1024;

export type MobilePreviewKind = "markdown" | "code" | "text" | "image" | "pdf" | "table" | "binary";

export interface SignedMobileAsset {
	readonly url: string;
	readonly downloadUrl: string;
	readonly mimeType: string;
	readonly previewKind: MobilePreviewKind;
	readonly fileName: string;
	readonly sizeBytes: number;
}

const IMAGE_MIME = new Map<string, string>([
	["png", "image/png"],
	["gif", "image/gif"],
	["jpg", "image/jpeg"],
	["jpeg", "image/jpeg"],
	["webp", "image/webp"],
	["avif", "image/avif"],
]);

const CODE_EXT_RE =
	/^(js|jsx|ts|tsx|mjs|cjs|py|r|json|yaml|yml|toml|css|go|rs|java|sh|bash|zsh|cpp|c|h|hpp|sql|xml|ini|conf)$/;
const SENSITIVE_SEGMENT_RE = /^(\.|credentials|id_(rsa|ed25519|ecdsa|dsa))|\.(pem|key|p12|pfx)$|:/i;

function classifyAsset(filePath: string): { previewKind: MobilePreviewKind; mimeType: string } {
	const ext = extname(filePath).slice(1).toLowerCase();
	const imageMime = IMAGE_MIME.get(ext);
	if (imageMime) return { previewKind: "image", mimeType: imageMime };
	if (ext === "pdf") return { previewKind: "pdf", mimeType: "application/pdf" };
	const textMime = "text/plain; charset=utf-8";
	if (ext === "md" || ext === "markdown") return { previewKind: "markdown", mimeType: textMime };
	if (ext === "csv" || ext === "tsv") return { previewKind: "table", mimeType: textMime };
	if (ext === "txt" || ext === "log") return { previewKind: "text", mimeType: textMime };
	if (CODE_EXT_RE.test(ext)) return { previewKind: "code", mimeType: textMime };
	return { previewKind: "binary", mimeType: "application/octet-stream" };
}

export function byteRange(header: string, size: number): readonly [number, number] | null {
	const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
	if (!match || size <= 0) return null;
	const [, rawStart, rawEnd] = match;
	if (!rawStart && !rawEnd) return null;
	const start = rawStart ? Number(rawStart) : Math.max(0, size - Number(rawEnd));
	const end = rawStart && rawEnd ? Math.min(size - 1, Number(rawEnd)) : size - 1;
	if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start > end || start >= size) {
		return null;
	}
	return [start, end] as const;
}

function deny(): never {
	throw new Error("文件不可访问或链接已过期");
}

function assertSafeRelativeSegments(relPath: string): void {
	const segments = relPath.split(/[\\/]/).filter(Boolean);
	if (segments.length === 0) deny();
	for (const part of segments) {
		if (part === "." || part === ".." || SENSITIVE_SEGMENT_RE.test(part)) deny();
	}
}

interface AssetGrant {
	readonly root: string;
	readonly path: string;
	readonly expires: number;
}

export class MobileAssets {
	private readonly secret = randomBytes(32);

	constructor(private readonly invoke: (method: string, args: unknown[]) => Promise<unknown>) {}

	private mac(payload: string, device: string): string {
		return createHmac("sha256", this.secret)
			.update(JSON.stringify([device, payload]))
			.digest("base64url");
	}

	verify(pathname: string, device: string, now = Date.now()): AssetGrant {
		if (!pathname.startsWith(ASSET_PREFIX)) deny();
		const [payload, signature, ...extra] = pathname.slice(ASSET_PREFIX.length).split(".");
		if (!payload || !signature || extra.length > 0) deny();
		const expected = Buffer.from(this.mac(payload, device), "utf8");
		const actual = Buffer.from(signature, "utf8");
		if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) deny();
		const grant = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as AssetGrant;
		if (
			!grant ||
			typeof grant.root !== "string" ||
			typeof grant.path !== "string" ||
			typeof grant.expires !== "number"
		) {
			deny();
		}
		if (now >= grant.expires) deny();
		return grant;
	}

	private async openChecked({ root, path: targetInput }: AssetGrant) {
		const absolute = resolve(root, targetInput);
		const sub = relative(root, absolute);
		if (!sub || isAbsolute(sub) || sub.split(sep).includes("..")) deny();
		assertSafeRelativeSegments(sub);

		const parentSub = dirname(sub);
		const entries = await this.invoke("workspace.listFiles", parentSub === "." ? [root] : [root, parentSub]);
		if (
			!Array.isArray(entries) ||
			!entries.some(
				(entry) =>
					entry &&
					typeof entry === "object" &&
					(entry as { kind?: unknown }).kind === "file" &&
					(entry as { name?: unknown }).name === basename(sub),
			)
		) {
			deny();
		}

		const base = canonical(root);
		const target = canonical(absolute);
		const canonicalSub = relative(base, target);
		if (!canonicalSub || isAbsolute(canonicalSub) || canonicalSub.split(sep).includes("..")) deny();
		assertSafeRelativeSegments(canonicalSub);
		if (target !== resolve(base, sub)) deny();

		const file = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		try {
			const info = await file.stat();
			if (!info.isFile() || info.size > MAX_PREVIEW_BYTES || canonical(absolute) !== target) deny();
			return { file, sizeBytes: info.size };
		} catch (error) {
			await file.close();
			throw error;
		}
	}

	async sign(input: unknown, device: string): Promise<SignedMobileAsset> {
		const { path: rawPath, projectCwd } = (input ?? {}) as { path?: unknown; projectCwd?: unknown };
		if (typeof rawPath !== "string" || !rawPath.trim()) deny();
		const trimmedPath = rawPath.trim();
		const root =
			typeof projectCwd === "string" && projectCwd.trim()
				? projectCwd.trim()
				: isAbsolute(trimmedPath)
					? dirname(trimmedPath)
					: undefined;
		if (!root || !isAbsolute(root)) deny();

		const grant: AssetGrant = { root, path: trimmedPath, expires: Date.now() + ASSET_TTL_MS };
		const { file, sizeBytes } = await this.openChecked(grant).catch(() => deny());
		await file.close();

		const payload = Buffer.from(JSON.stringify(grant), "utf8").toString("base64url");
		const url = `${ASSET_PREFIX}${payload}.${this.mac(payload, device)}`;
		return {
			url,
			downloadUrl: `${url}?download=1`,
			fileName: basename(trimmedPath),
			sizeBytes,
			...classifyAsset(trimmedPath),
		};
	}

	async serve(req: IncomingMessage, res: ServerResponse, url: URL, device: string): Promise<void> {
		const grant = this.verify(url.pathname, device);
		const { file, sizeBytes } = await this.openChecked(grant);
		try {
			const { mimeType, previewKind } = classifyAsset(grant.path);
			const attachment = previewKind === "binary" || url.searchParams.get("download") === "1";
			const csp =
				previewKind === "pdf" && !attachment
					? "default-src 'none'; frame-ancestors 'self'"
					: "default-src 'none'; frame-ancestors 'self'; sandbox";
			const encodedName = encodeURIComponent(basename(grant.path)).replaceAll("'", "%27");
			res.setHeader("Content-Type", mimeType);
			res.setHeader("X-Content-Type-Options", "nosniff");
			res.setHeader("Content-Security-Policy", csp);
			res.setHeader("Cache-Control", "private, no-store");
			res.setHeader("Accept-Ranges", "bytes");
			res.setHeader(
				"Content-Disposition",
				`${attachment ? "attachment" : "inline"}; filename*=UTF-8''${encodedName}`,
			);

			const rangeHeader = typeof req.headers.range === "string" ? req.headers.range : "";
			const bounds = rangeHeader
				? byteRange(rangeHeader, sizeBytes)
				: ([0, Math.max(0, sizeBytes - 1)] as const);
			if (!bounds) {
				res.writeHead(416, { "Content-Range": `bytes */${sizeBytes}` });
				res.end();
				return;
			}
			const [start, end] = bounds;
			if (rangeHeader) {
				res.setHeader("Content-Range", `bytes ${start}-${end}/${sizeBytes}`);
			}
			const contentLength = sizeBytes === 0 ? 0 : end - start + 1;
			res.writeHead(rangeHeader ? 206 : 200, { "Content-Length": contentLength });
			if (sizeBytes === 0 || (req.method || "GET").toUpperCase() === "HEAD") {
				res.end();
				return;
			}
			await pipeline(file.createReadStream({ start, end }), res);
		} finally {
			await file.close();
		}
	}
}
