import { createHash } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { open } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import { lstatOrNull } from "../../fs-helpers";
import { type ArtifactComment, type ArtifactCommentAnchor, NshHostError } from "../types";
import { detectSupportedRasterMagic, readSupportedRasterDimensions } from "./artifact-comment-image-meta";

export const MAX_BINARY_DIGEST_BYTES = 50 * 1024 * 1024;
export const MAX_TEXT_REANCHOR_BYTES = 2 * 1024 * 1024;
const HEADER_SNIFF_BYTES = 64 * 1024;
const BINARY_EXT_RE =
	/\.(?:png|jpe?g|gif|webp|bmp|tiff?|avif|heic|ico|pdf|zip|gz|tar|parquet|rds|h5ad|bam|cram)$/i;

export interface ReanchorDigestInfo {
	readonly sha256: string;
	readonly bytes?: number;
	readonly imageWidth?: number;
	readonly imageHeight?: number;
	readonly capturedAt?: number;
}
export interface ComputedArtifactDigest extends ReanchorDigestInfo {
	readonly bytes: number;
	readonly capturedAt: number;
	readonly text?: string;
}
export const toArtifactCommentDigest = (d: ReanchorDigestInfo, now = Date.now()) =>
	d.bytes === undefined
		? undefined
		: {
				sha256: d.sha256,
				bytes: d.bytes,
				...(d.imageWidth ? { imageWidth: d.imageWidth } : {}),
				...(d.imageHeight ? { imageHeight: d.imageHeight } : {}),
				capturedAt: d.capturedAt ?? now,
			};
export function applyDigestToAnchor(
	a: ArtifactCommentAnchor,
	d: ComputedArtifactDigest,
): ArtifactCommentAnchor {
	const w = d.imageWidth ?? a.imageWidth;
	const h = d.imageHeight ?? a.imageHeight;
	return {
		...a,
		fileSha256: d.sha256,
		...(w ? { imageWidth: w } : {}),
		...(h ? { imageHeight: h } : {}),
		artifactDigest: toArtifactCommentDigest(d, d.capturedAt),
	};
}
export function reanchorDigestComment(c: ArtifactComment, sha: string, now: number, d?: ReanchorDigestInfo) {
	const out = (comment: ArtifactComment, changed: boolean, outdated: boolean) => ({
		comment,
		changed,
		reanchored: false,
		outdated,
	});
	const curSha = (d?.sha256 ?? sha).toLowerCase();
	const ad = c.anchor.artifactDigest;
	const recSha = (c.anchor.fileSha256 ?? ad?.sha256)?.toLowerCase();
	if (!recSha) {
		const meta = d ? toArtifactCommentDigest(d, now) : undefined;
		const anchor = { ...c.anchor, fileSha256: curSha, ...(meta ? { artifactDigest: meta } : {}) };
		return out({ ...c, anchor, updatedAt: now }, true, c.status === "outdated");
	}
	const recW = ad?.imageWidth ?? c.anchor.imageWidth;
	const recH = ad?.imageHeight ?? c.anchor.imageHeight;
	const dimsOk =
		(!recW || !d?.imageWidth || recW === d.imageWidth) &&
		(!recH || !d?.imageHeight || recH === d.imageHeight);
	if (recSha === curSha && dimsOk) {
		if (c.status !== "outdated") return out(c, false, false);
		const { outdatedReason: _r, outdatedDetectedSha256: _d, ...rest } = c;
		return out(
			{ ...rest, status: c.submittedMessageId ? "submitted" : "draft", updatedAt: now },
			true,
			false,
		);
	}
	if (c.status === "resolved") return out(c, false, false);
	const reason = "artifact_digest_changed" as const;
	const changed =
		c.status !== "outdated" || c.outdatedReason !== reason || c.outdatedDetectedSha256 !== curSha;
	const next: ArtifactComment = changed
		? { ...c, status: "outdated", outdatedReason: reason, outdatedDetectedSha256: curSha, updatedAt: now }
		: c;
	return out(next, changed, true);
}
function failFile(strict: boolean, missing: boolean): null {
	if (!strict) return null;
	throw new NshHostError(
		missing ? "FILE_NOT_FOUND" : "INVALID_FILE",
		missing ? "Target artifact file not found" : "Target artifact must be a regular file <= 50 MiB",
	);
}
async function checkNoSymlinkSegments(
	rootDir: string,
	absPath: string,
): Promise<"ok" | "missing" | "invalid"> {
	const rel = relative(rootDir, absPath);
	if (!rel || rel === "." || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return "invalid";
	const segments = rel.split(sep).filter(Boolean);
	let cursor = rootDir;
	for (let i = 0; i < segments.length; i += 1) {
		cursor = join(cursor, segments[i] as string);
		const segInfo = await lstatOrNull(cursor);
		if (!segInfo) return "missing";
		if (segInfo.isSymbolicLink()) return "invalid";
		if (i < segments.length - 1 && !segInfo.isDirectory()) return "invalid";
	}
	return "ok";
}

async function readDigestStream(
	absPath: string,
	wantText: boolean,
	strict: boolean,
	now: number,
	rootDir?: string,
) {
	if (rootDir) {
		const segCheck = await checkNoSymlinkSegments(rootDir, absPath);
		if (segCheck !== "ok") return failFile(strict, segCheck === "missing");
	}
	const info = await lstatOrNull(absPath);
	if (!info || info.isSymbolicLink() || !info.isFile() || info.size > MAX_BINARY_DIGEST_BYTES)
		return failFile(strict, !info);
	const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);
	const fh = await open(absPath, flags).catch((e: NodeJS.ErrnoException) =>
		failFile(strict, e.code === "ENOENT"),
	);
	if (!fh) return null;
	try {
		const st = await fh.stat();
		if (!st.isFile() || st.dev !== info.dev || st.ino !== info.ino || st.size > MAX_BINARY_DIGEST_BYTES) {
			return failFile(strict, false);
		}
		let collectText = wantText && !BINARY_EXT_RE.test(absPath) && st.size <= MAX_TEXT_REANCHOR_BYTES;
		const hash = createHash("sha256");
		const headBuf = Buffer.allocUnsafe(HEADER_SNIFF_BYTES);
		const textChunks: Buffer[] = [];
		let headBytes = 0;
		let bytes = 0;
		for await (const raw of fh.createReadStream({ autoClose: false })) {
			const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
			bytes += chunk.length;
			if (bytes > MAX_BINARY_DIGEST_BYTES) return failFile(strict, false);
			hash.update(chunk);
			if (headBytes < headBuf.length)
				headBytes += chunk.copy(headBuf, headBytes, 0, headBuf.length - headBytes);
			if (collectText) {
				if (bytes > MAX_TEXT_REANCHOR_BYTES) {
					collectText = false;
					textChunks.length = 0;
				} else {
					textChunks.push(chunk);
				}
			}
		}
		const head = headBuf.subarray(0, headBytes);
		const mime = detectSupportedRasterMagic(head);
		const dims = mime ? readSupportedRasterDimensions(head, mime) : undefined;
		const text = collectText && !mime ? Buffer.concat(textChunks).toString("utf8") : undefined;
		return {
			sha256: hash.digest("hex"),
			bytes,
			...(dims ? { imageWidth: dims.width, imageHeight: dims.height } : {}),
			capturedAt: now,
			...(text !== undefined ? { text } : {}),
		} satisfies ComputedArtifactDigest;
	} finally {
		await fh.close().catch(() => undefined);
	}
}
export const computeArtifactDigest = (absPath: string, now = Date.now(), rootDir?: string) =>
	readDigestStream(absPath, false, false, now, rootDir);
export const readArtifactForReanchor = (
	absPath: string,
	strict: boolean,
	now = Date.now(),
	rootDir?: string,
) => readDigestStream(absPath, true, strict, now, rootDir);
