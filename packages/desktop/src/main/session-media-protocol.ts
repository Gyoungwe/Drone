import { lstat, readFile, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { SESSION_MEDIA_FILENAME_RE, SESSION_MEDIA_PROTOCOL } from "@drone/shared";

export { SESSION_MEDIA_PROTOCOL };

const MIME_BY_EXT: Readonly<Record<string, string>> = {
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".webp": "image/webp",
	".gif": "image/gif",
};

const MAX_MEDIA_BYTES = 64 * 1024 * 1024;

function denied(status: number, message: string): Response {
	return new Response(message, {
		status,
		headers: {
			"content-type": "text/plain; charset=utf-8",
			"x-content-type-options": "nosniff",
		},
	});
}

function defaultAgentDir(): string {
	return process.env.PI_CODING_AGENT_DIR?.trim() || join(homedir(), ".pi", "agent");
}

function isInsideDir(root: string, target: string): boolean {
	const rel = relative(root, target);
	return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel) && !rel.split(sep).includes("..");
}

function extractMediaFileName(requestUrl: string): string | null {
	let url: URL;
	try {
		url = new URL(requestUrl);
	} catch {
		return null;
	}
	if (url.protocol !== `${SESSION_MEDIA_PROTOCOL}:` || url.hostname !== "media") return null;
	const rawPath = url.pathname;
	if (rawPath.includes("..") || rawPath.includes("\\") || /%2f|%5c/i.test(rawPath)) return null;
	let decoded: string;
	try {
		decoded = decodeURIComponent(rawPath).replace(/^\/+/, "");
	} catch {
		return null;
	}
	if (!decoded || decoded.includes("/") || decoded.includes("\\")) return null;
	return SESSION_MEDIA_FILENAME_RE.test(decoded) ? decoded : null;
}

/**
 * 创建 `drone-media://media/<sha256>.<ext>` 只读协议处理器：
 * 仅服务 `<agentDir>/drone/session-media/` 内严格匹配 SHA-256 白名单的常规图片文件，
 * `lstat` 与 `realpath` 双重拒绝符号链接与路径穿越，返回强缓存响应。
 */
export function createSessionMediaHandler(resolveAgentDir: () => string = defaultAgentDir) {
	return async function handleSessionMediaRequest(request: Request): Promise<Response> {
		if (request.method !== "GET") return denied(405, "method not allowed");
		const fileName = extractMediaFileName(request.url);
		if (!fileName) return denied(400, "invalid media id");

		const mediaRoot = join(resolveAgentDir(), "drone", "session-media");
		const target = resolve(mediaRoot, fileName);
		if (!isInsideDir(mediaRoot, target)) return denied(403, "outside session media directory");

		try {
			const info = await lstat(target);
			if (info.isSymbolicLink()) return denied(403, "symlinks are not allowed");
			if (!info.isFile()) return denied(404, "not found");
			if (info.size > MAX_MEDIA_BYTES) return denied(413, "media file too large");

			const realRoot = await realpath(mediaRoot);
			const realTarget = await realpath(target);
			if (!isInsideDir(realRoot, realTarget)) return denied(403, "outside session media directory");

			const mimeType = MIME_BY_EXT[extname(fileName).toLowerCase()];
			if (!mimeType) return denied(400, "unsupported media type");

			const body = await readFile(realTarget);
			return new Response(body, {
				status: 200,
				headers: {
					"content-type": mimeType,
					"cache-control": "public, max-age=31536000, immutable",
					"content-security-policy": "default-src 'none'",
					"x-content-type-options": "nosniff",
					"referrer-policy": "no-referrer",
				},
			});
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code === "ENOENT") return denied(404, "not found");
			return denied(403, "access denied");
		}
	};
}

export const handleSessionMediaRequest = createSessionMediaHandler();
