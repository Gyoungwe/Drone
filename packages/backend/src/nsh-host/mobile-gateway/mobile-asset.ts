import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { type BigIntStats, constants, lstatSync, realpathSync } from "node:fs";
import { open } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { basename, dirname, extname, isAbsolute, parse, relative, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { hasControlChars } from "@gyoungwe/drone-contracts";
import { foldPath as foldCase } from "@gyoungwe/drone-contracts/permissions";
import { matchesCanonicalOrDarwinAlias } from "../handlers/workspace-path-resolve";

const canonical = realpathSync.native ?? realpathSync;
const ASSET_PREFIX = "/api/mobile-asset/";
const ASSET_TTL_MS = 15 * 60 * 1000;
const MAX_PREVIEW_BYTES = 25 * 1024 * 1024;
const OPEN_RDONLY_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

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
const SENSITIVE_SECRET_RE =
	/^(id_(rsa|ed25519|ecdsa|dsa)|authorized_keys$|known_hosts$|_?netrc$)|(^|[._-])credentials|\.(pem|key|p12|pfx|p8|ppk|jks|keystore|kdbx)$|:/i;
const SENSITIVE_ANCESTOR_RE = /^(\.(git|ssh|gnupg|aws|kube|docker|npm|netrc|npmrc|pypirc|pgpass|pi)$|\.env)/i;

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
	const parsedStart = rawStart ? Number(rawStart) : undefined;
	const parsedEnd = rawEnd ? Number(rawEnd) : undefined;
	if (
		(parsedStart !== undefined && !Number.isSafeInteger(parsedStart)) ||
		(parsedEnd !== undefined && !Number.isSafeInteger(parsedEnd))
	) {
		return null;
	}
	const start = parsedStart !== undefined ? parsedStart : Math.max(0, size - (parsedEnd ?? 0));
	const end = parsedStart !== undefined && parsedEnd !== undefined ? Math.min(size - 1, parsedEnd) : size - 1;
	if (
		!Number.isSafeInteger(start) ||
		!Number.isSafeInteger(end) ||
		start < 0 ||
		start > end ||
		start >= size
	) {
		return null;
	}
	return [start, end] as const;
}

function deny(): never {
	throw new Error("文件不可访问或链接已过期");
}

function matchesSensitiveName(part: string, allowBenignDot: boolean): boolean {
	if (SENSITIVE_SECRET_RE.test(part)) return true;
	return allowBenignDot ? SENSITIVE_ANCESTOR_RE.test(part) : part.startsWith(".");
}

function isSensitiveSegment(part: string, allowBenignDot = false): boolean {
	const trimmed = part.replace(/[. ]+$/, "");
	if (!trimmed || part !== trimmed || part === "." || part === "..") return true;
	if (matchesSensitiveName(part, allowBenignDot)) return true;
	if (/%[0-9a-f]{2}/i.test(part)) {
		try {
			const decoded = decodeURIComponent(part);
			const decodedTrimmed = decoded.replace(/[. ]+$/, "");
			if (
				!decodedTrimmed ||
				decoded !== decodedTrimmed ||
				decoded === "." ||
				decoded === ".." ||
				/[\\/]/.test(decoded) ||
				matchesSensitiveName(decoded, allowBenignDot)
			) {
				return true;
			}
		} catch {
			// Invalid percent-encoding remains literal and already passed raw checks.
		}
	}
	return false;
}

function assertSafeRelativeSegments(relPath: string): void {
	if (!relPath || hasControlChars(relPath)) deny();
	const segments = relPath.split(/[\\/]/).filter(Boolean);
	if (segments.length === 0) deny();
	for (const part of segments) {
		if (isSensitiveSegment(part, false)) deny();
	}
}

function assertSafeRootSegments(absPath: string): void {
	if (!absPath || hasControlChars(absPath) || !isAbsolute(absPath)) deny();
	const rootPrefix = parse(absPath).root;
	const segments = absPath.slice(rootPrefix.length).split(/[\\/]/).filter(Boolean);
	if (segments.length === 0) deny();
	for (const part of segments) {
		if (isSensitiveSegment(part, true)) deny();
	}
}

function isContainedRelative(relPath: string): boolean {
	if (!relPath || isAbsolute(relPath)) return false;
	const parts = relPath.split(/[\\/]/).filter(Boolean);
	return parts.length > 0 && !parts.includes("..");
}

function statNoSymlinkFile(baseDir: string, relPath: string) {
	let current = baseDir;
	let leafStat: BigIntStats | undefined;
	for (const part of relPath.split(/[\\/]/).filter(Boolean)) {
		current = resolve(current, part);
		const st = lstatSync(current, { bigint: true, throwIfNoEntry: false });
		if (!st || st.isSymbolicLink()) deny();
		leafStat = st;
	}
	if (!leafStat?.isFile()) deny();
	return leafStat;
}

function resolveRelativeInside(root: string, base: string, targetInput: string): string {
	if (!targetInput || hasControlChars(targetInput)) deny();
	if (!isAbsolute(targetInput)) {
		assertSafeRelativeSegments(targetInput);
		const sub = relative(base, resolve(base, targetInput));
		if (!isContainedRelative(sub)) deny();
		return sub;
	}
	assertSafeRootSegments(targetInput);
	const absInput = resolve(targetInput);
	const relFromRoot = relative(root, absInput);
	if (isContainedRelative(relFromRoot)) {
		assertSafeRelativeSegments(relFromRoot);
		return relFromRoot;
	}
	const relFromBase = relative(base, absInput);
	if (isContainedRelative(relFromBase)) {
		assertSafeRelativeSegments(relFromBase);
		return relFromBase;
	}
	const canonTarget = canonical(absInput);
	const relCanon = relative(base, canonTarget);
	if (!isContainedRelative(relCanon)) deny();
	const depth = relCanon.split(/[\\/]/).filter(Boolean).length;
	let cursor = absInput;
	for (let i = 0; i < depth; i += 1) {
		const st = lstatSync(cursor, { throwIfNoEntry: false });
		if (!st || st.isSymbolicLink()) deny();
		cursor = dirname(cursor);
	}
	if (foldCase(canonical(cursor)) !== foldCase(base)) deny();
	assertSafeRelativeSegments(relCanon);
	return relCanon;
}

export function buildContentDisposition(fileName: string, attachment: boolean): string {
	const safeName = fileName.replaceAll(/[\r\n\0]/g, "_");
	const asciiFallback = safeName.replaceAll(/[^A-Za-z0-9._ -]/g, "_").trim() || "download";
	const encodedName = encodeURIComponent(safeName).replaceAll(
		/[!'()*]/g,
		(ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
	);
	return `${attachment ? "attachment" : "inline"}; filename="${asciiFallback}"; filename*=UTF-8''${encodedName}`;
}

export type OwningRootResolver = (
	rawPath: string,
	rawCwd?: string,
) => Promise<{ readonly owningRoot: string; readonly canonicalTarget: string }>;

interface AssetGrant {
	readonly root: string;
	readonly path: string;
	readonly expires: number;
}

export class MobileAssets {
	private readonly secret = randomBytes(32);

	constructor(
		private readonly invoke: (method: string, args: unknown[]) => Promise<unknown>,
		private readonly resolveOwningRoot?: OwningRootResolver,
	) {}

	private mac(payload: string, device: string): string {
		return createHmac("sha256", this.secret)
			.update(JSON.stringify([device, payload]))
			.digest("base64url");
	}

	verify(pathname: string, device: string, now = Date.now()): AssetGrant {
		if (!device || !pathname.startsWith(ASSET_PREFIX)) deny();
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
			typeof grant.expires !== "number" ||
			!Number.isFinite(grant.expires)
		) {
			deny();
		}
		if (now >= grant.expires) deny();
		return grant;
	}

	private async openChecked({ root, path: targetInput }: AssetGrant) {
		assertSafeRootSegments(root);
		const base = canonical(root);
		assertSafeRootSegments(base);

		const sub = resolveRelativeInside(root, base, targetInput);
		assertSafeRelativeSegments(sub);
		statNoSymlinkFile(base, sub);

		if (this.resolveOwningRoot) {
			const resolved = await this.resolveOwningRoot(resolve(base, sub), root).catch(() => deny());
			if (foldCase(resolved.owningRoot) !== foldCase(base)) deny();
			const verifiedSub = relative(resolved.owningRoot, resolved.canonicalTarget);
			if (!isContainedRelative(verifiedSub)) deny();
			assertSafeRelativeSegments(verifiedSub);
		}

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

		const expectedTarget = resolve(base, sub);
		const target = canonical(expectedTarget);
		const canonicalSub = relative(base, target);
		if (!isContainedRelative(canonicalSub)) deny();
		assertSafeRelativeSegments(canonicalSub);
		if (foldCase(target) !== foldCase(expectedTarget)) deny();
		const beforeStat = statNoSymlinkFile(base, sub);

		const file = await open(target, OPEN_RDONLY_FLAGS);
		try {
			const info = await file.stat({ bigint: true });
			const afterStat = statNoSymlinkFile(base, sub);
			if (
				!info.isFile() ||
				info.size > MAX_PREVIEW_BYTES ||
				info.dev !== beforeStat.dev ||
				info.ino !== beforeStat.ino ||
				info.dev !== afterStat.dev ||
				info.ino !== afterStat.ino ||
				foldCase(canonical(expectedTarget)) !== foldCase(target)
			) {
				deny();
			}
			return { file, sizeBytes: Number(info.size) };
		} catch (error) {
			await file.close();
			throw error;
		}
	}

	async sign(input: unknown, device: string): Promise<SignedMobileAsset> {
		if (!device) deny();
		const { path: rawPath, projectCwd } = (input ?? {}) as { path?: unknown; projectCwd?: unknown };
		if (typeof rawPath !== "string" || !rawPath.trim() || hasControlChars(rawPath)) deny();
		const trimmedPath = rawPath.trim();
		const rawCwd =
			typeof projectCwd === "string" && projectCwd.trim() && !hasControlChars(projectCwd)
				? projectCwd.trim()
				: undefined;

		let grant: AssetGrant;
		if (this.resolveOwningRoot) {
			const { owningRoot, canonicalTarget } = await this.resolveOwningRoot(trimmedPath, rawCwd).catch(() =>
				deny(),
			);
			const relPath = relative(owningRoot, canonicalTarget);
			if (!isContainedRelative(relPath)) deny();
			assertSafeRelativeSegments(relPath);
			grant = { root: owningRoot, path: relPath, expires: Date.now() + ASSET_TTL_MS };
		} else {
			const root = rawCwd ?? (isAbsolute(trimmedPath) ? dirname(trimmedPath) : undefined);
			if (!root || !isAbsolute(root) || hasControlChars(root)) deny();
			if (!rawCwd && isSensitiveSegment(basename(root), false)) deny();
			const unresolvedAbs = isAbsolute(trimmedPath) ? resolve(trimmedPath) : resolve(root, trimmedPath);
			let canonTarget = "";
			try {
				canonTarget = canonical(unresolvedAbs);
			} catch {
				deny();
			}
			if (!matchesCanonicalOrDarwinAlias(unresolvedAbs, canonTarget, foldCase)) deny();
			grant = { root, path: trimmedPath, expires: Date.now() + ASSET_TTL_MS };
		}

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
			res.setHeader("Content-Type", mimeType);
			res.setHeader("X-Content-Type-Options", "nosniff");
			res.setHeader("Content-Security-Policy", csp);
			res.setHeader("Cache-Control", "private, no-store");
			res.setHeader("Referrer-Policy", "no-referrer");
			res.setHeader("Accept-Ranges", "bytes");
			res.setHeader("Content-Disposition", buildContentDisposition(basename(grant.path), attachment));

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
			await pipeline(file.createReadStream({ start, end, autoClose: false }), res);
		} finally {
			await file.close();
		}
	}
}
