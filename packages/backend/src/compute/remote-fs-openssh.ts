import { extname } from "node:path";
import type { HostProfile, TransportExecRequest, TransportExecResult } from "@drone/compute";
import type {
	RemoteDirListing,
	RemoteFilePreview,
	RemoteFsEntry,
} from "@gyoungwe/drone-contracts/nsh-protocol";
import { OpenSshRunnerTransport } from "./process-runner-transports";

export const REMOTE_FS_TIMEOUT_MS = 15_000;
export const REMOTE_DIR_MAX_ENTRIES = 500;
export const REMOTE_PREVIEW_MAX_BYTES = 512 * 1024;
export const REMOTE_PULL_MAX_BYTES = 20 * 1024 * 1024;

/**
 * Constant Python helper executed over `ssh ... python3 -c <script>` with `shell: false`.
 * All paths and limits are passed exclusively via stdin JSON — zero shell interpolation.
 */
export const REMOTE_FS_PYTHON_SCRIPT = `
import base64, errno, json, os, stat, sys
req = json.load(sys.stdin)
op = req["op"]
raw_path = req["path"]
def reply(**kw):
    sys.stdout.write(json.dumps(kw))
    sys.stdout.flush()
    sys.exit(0)
def fail(code, msg):
    sys.stdout.write(json.dumps({"error": msg, "code": code}))
    sys.stdout.flush()
    sys.exit(0)
def is_link(p, st):
    return stat.S_ISLNK(st.st_mode) or getattr(os.path, "isjunction", lambda _x: False)(p) or getattr(st, "st_reparse_tag", 0) in (0xA0000003, 0xA000000C)
def expand_path(p):
    if not isinstance(p, str) or not p or "\\0" in p or "\\n" in p or "\\r" in p:
        fail("bad_path", "Invalid remote path")
    if p == "~" or p == "~/":
        return os.path.realpath(os.path.expanduser("~"))
    if p.startswith("~/"):
        body = p[2:]
        if any(s in ("..", ".") for s in body.split("/") if s):
            fail("bad_path", "Path traversal is not allowed")
        return os.path.join(os.path.realpath(os.path.expanduser("~")), body)
    if not p.startswith("/") or any(s in ("..", ".") for s in p.split("/") if s):
        fail("bad_path", "Invalid remote path")
    return p
target = expand_path(raw_path)
if op == "list":
    limit = max(1, min(int(req.get("limit", 500)), 500))
    try:
        st = os.lstat(target)
    except FileNotFoundError:
        reply(exists=False, entries=[], truncated=False)
    except OSError as e:
        fail("io_error", str(e))
    if not stat.S_ISDIR(st.st_mode):
        fail("not_dir", "Remote path is not a directory")
    entries = []
    truncated = False
    try:
        with os.scandir(target) as it:
            for de in it:
                if len(entries) >= limit:
                    truncated = True
                    break
                try:
                    info = de.stat(follow_symlinks=False)
                    mode = info.st_mode
                    kind = "symlink" if is_link(de.path, info) else "dir" if stat.S_ISDIR(mode) else "file" if stat.S_ISREG(mode) else "other"
                    entries.append({
                        "name": de.name,
                        "kind": kind,
                        "size": int(info.st_size) if kind == "file" else None,
                        "mtimeMs": int(info.st_mtime * 1000),
                    })
                except OSError:
                    entries.append({"name": de.name, "kind": "other"})
    except OSError as e:
        fail("io_error", str(e))
    reply(exists=True, entries=entries, truncated=truncated)
elif op == "read":
    max_bytes = max(1, min(int(req.get("maxBytes", 524288)), 20971520))
    strict_max = bool(req.get("strictMax", False))
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
    try:
        if is_link(target, os.lstat(target)):
            fail("symlink", "Refusing to read symbolic link")
        fd = os.open(target, flags)
    except FileNotFoundError:
        fail("not_found", "Remote file not found")
    except OSError as e:
        if e.errno in (errno.ELOOP, getattr(errno, "EMLINK", -1)):
            fail("symlink", "Refusing to read symbolic link")
        fail("io_error", str(e))
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode):
            fail("not_regular", "Remote path is not a regular file")
        total = int(info.st_size)
        if strict_max and total > max_bytes:
            fail("too_large", "Remote file exceeds maximum size")
        with os.fdopen(fd, "rb") as stream:
            fd = -1
            data = stream.read(max_bytes + 1)
        exceeded = len(data) > max_bytes
        if strict_max and exceeded:
            fail("too_large", "Remote file exceeds maximum size")
        if exceeded:
            data = data[:max_bytes]
        total = max(total, len(data) + (1 if exceeded else 0))
        truncated = (not strict_max) and (exceeded or total > len(data))
        reply(dataBase64=base64.b64encode(data).decode("ascii"), totalBytes=total, truncated=truncated)
    finally:
        if fd >= 0:
            try:
                os.close(fd)
            except OSError:
                pass
elif op == "mkdir":
    try:
        st = os.lstat(target)
        if is_link(target, st):
            fail("not_dir", "Refusing to create directory through symbolic link or non-directory")
        if stat.S_ISDIR(st.st_mode):
            reply(created=False)
        fail("not_dir", "Remote path exists and is not a directory")
    except FileNotFoundError:
        pass
    except OSError as e:
        fail("io_error", str(e))
    anc = os.path.dirname(target)
    while anc and anc != "/":
        try:
            ast = os.lstat(anc)
            if is_link(anc, ast) or not stat.S_ISDIR(ast.st_mode):
                fail("not_dir", "Refusing to create directory through symbolic link or non-directory")
            break
        except FileNotFoundError:
            nxt = os.path.dirname(anc)
            if nxt == anc:
                break
            anc = nxt
        except OSError as e:
            fail("io_error", str(e))
    try:
        os.makedirs(target, exist_ok=True)
        reply(created=True)
    except OSError as e:
        fail("io_error", str(e))
else:
    fail("bad_op", "Unsupported operation")
`;

export interface RemoteFsExecTransport {
	exec(request: TransportExecRequest): Promise<TransportExecResult>;
	close(): Promise<void>;
}

export function sanitizeRemoteError(error: unknown, fallback = "Remote operation failed"): string {
	const raw = error instanceof Error ? error.message : String(error ?? fallback);
	const cleaned = raw
		.replaceAll(
			/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/gu,
			"[redacted-key]",
		)
		.replaceAll(/(?:password|passphrase|token|secret)\s*[=:]\s*\S+/giu, "[redacted]")
		.replaceAll(/(?:\/[^\s'"]+\/\.ssh\/[^\s'"]+|~\/\.ssh\/[^\s'"]+)/gu, "[key-path]")
		.replaceAll(/[\r\n\t]+/gu, " ")
		.trim();
	return (cleaned || fallback).slice(0, 400);
}

export function joinRemotePath(dirPath: string, name: string): string {
	if (dirPath === "/") return `/${name}`;
	if (dirPath === "~/") return `~/${name}`;
	return `${dirPath.replace(/\/+$/u, "")}/${name}`;
}

export function sortRemoteEntries(entries: RemoteFsEntry[]): RemoteFsEntry[] {
	return entries.sort((a, b) => {
		const rank = (k: RemoteFsEntry["kind"]) => (k === "dir" ? 0 : 1);
		const diff = rank(a.kind) - rank(b.kind);
		return diff !== 0 ? diff : a.name.localeCompare(b.name);
	});
}

const IMAGE_MIME_BY_EXT: Readonly<Record<string, string>> = {
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".webp": "image/webp",
	".gif": "image/gif",
};

function looksBinary(buf: Buffer): boolean {
	const sampleLen = Math.min(buf.byteLength, 8192);
	if (sampleLen === 0) return false;
	let suspicious = 0;
	for (let i = 0; i < sampleLen; i += 1) {
		const b = buf[i] ?? 0;
		if (b === 0) return true;
		if (b < 0x09 || (b > 0x0d && b < 0x20)) suspicious += 1;
	}
	return suspicious / sampleLen > 0.3;
}

export function buildRemoteFilePreview(
	hostId: string,
	path: string,
	data: Buffer,
	totalBytes: number,
	truncated: boolean,
): RemoteFilePreview {
	const imageMime = IMAGE_MIME_BY_EXT[extname(path).toLowerCase()];
	if (imageMime && !truncated && totalBytes <= REMOTE_PREVIEW_MAX_BYTES) {
		return {
			hostId,
			path,
			content: "",
			dataUrl: `data:${imageMime};base64,${data.toString("base64")}`,
			bytes: data.byteLength,
			totalBytes,
			truncated: false,
			binary: true,
		};
	}
	if (looksBinary(data)) {
		return { hostId, path, content: "", bytes: data.byteLength, totalBytes, truncated, binary: true };
	}
	return {
		hostId,
		path,
		content: data.toString("utf8"),
		bytes: data.byteLength,
		totalBytes,
		truncated,
		binary: false,
	};
}

async function execOpenSshJson<T>(
	host: HostProfile,
	agentDir: string,
	payload: Record<string, unknown>,
	options?: {
		readonly timeoutMs?: number;
		readonly maxResponseBytes?: number;
		readonly transport?: RemoteFsExecTransport;
	},
): Promise<T> {
	const transport =
		options?.transport ??
		new OpenSshRunnerTransport(
			host,
			{
				timeoutMs: options?.timeoutMs ?? REMOTE_FS_TIMEOUT_MS,
				maxResponseBytes: options?.maxResponseBytes ?? 32 * 1024 * 1024,
			},
			agentDir,
			"",
			"",
		);
	try {
		const result = await transport.exec({
			argv: ["python3", "-c", REMOTE_FS_PYTHON_SCRIPT],
			stdin: JSON.stringify(payload),
			timeoutMs: options?.timeoutMs ?? REMOTE_FS_TIMEOUT_MS,
		});
		if (result.exitCode !== 0) {
			const stderr = Buffer.from(result.stderr).toString("utf8");
			throw new Error(sanitizeRemoteError(stderr || "OpenSSH remote-fs command failed"));
		}
		const parsed = JSON.parse(Buffer.from(result.stdout).toString("utf8")) as T & {
			error?: string;
			code?: string;
		};
		if (parsed && typeof parsed === "object" && typeof parsed.error === "string") {
			throw new Error(sanitizeRemoteError(parsed.error));
		}
		return parsed;
	} finally {
		if (!options?.transport) await transport.close();
	}
}

export async function listRemoteDirOpenSsh(
	host: HostProfile,
	dirPath: string,
	agentDir: string,
	transport?: RemoteFsExecTransport,
): Promise<RemoteDirListing> {
	const res = await execOpenSshJson<{
		exists: boolean;
		entries: Array<{ name: string; kind: RemoteFsEntry["kind"]; size?: number | null; mtimeMs?: number }>;
		truncated: boolean;
	}>(
		host,
		agentDir,
		{ op: "list", path: dirPath, limit: REMOTE_DIR_MAX_ENTRIES },
		{ timeoutMs: REMOTE_FS_TIMEOUT_MS, transport },
	);
	const entries: RemoteFsEntry[] = (res.entries ?? []).map((e) => ({
		name: e.name,
		path: joinRemotePath(dirPath, e.name),
		kind: e.kind,
		...(typeof e.size === "number" ? { size: e.size } : {}),
		...(typeof e.mtimeMs === "number" ? { mtimeMs: e.mtimeMs } : {}),
	}));
	return {
		hostId: host.alias,
		path: dirPath,
		exists: Boolean(res.exists),
		entries: sortRemoteEntries(entries),
		truncated: Boolean(res.truncated),
	};
}

export async function readRemoteBytesOpenSsh(
	host: HostProfile,
	filePath: string,
	agentDir: string,
	maxBytes: number,
	strictMax: boolean,
	transport?: RemoteFsExecTransport,
): Promise<{ data: Buffer; totalBytes: number; truncated: boolean }> {
	const res = await execOpenSshJson<{ dataBase64: string; totalBytes: number; truncated: boolean }>(
		host,
		agentDir,
		{ op: "read", path: filePath, maxBytes, strictMax },
		{
			timeoutMs: strictMax ? 60_000 : REMOTE_FS_TIMEOUT_MS,
			maxResponseBytes: Math.ceil(maxBytes * 1.4) + 65_536,
			transport,
		},
	);
	const data = Buffer.from(res.dataBase64 ?? "", "base64");
	if (strictMax && data.byteLength > maxBytes) throw new Error("Remote file exceeds maximum size");
	return { data, totalBytes: res.totalBytes ?? data.byteLength, truncated: Boolean(res.truncated) };
}

export async function mkdirRemoteOpenSsh(
	host: HostProfile,
	dirPath: string,
	agentDir: string,
	transport?: RemoteFsExecTransport,
): Promise<{ created: boolean; path: string }> {
	const res = await execOpenSshJson<{ created: boolean }>(
		host,
		agentDir,
		{ op: "mkdir", path: dirPath },
		{ timeoutMs: REMOTE_FS_TIMEOUT_MS, transport },
	);
	return { created: Boolean(res.created), path: dirPath };
}
