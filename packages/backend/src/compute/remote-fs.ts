import { mkdir } from "node:fs/promises";
import { dirname, isAbsolute, posix } from "node:path";
import type { HostProfile } from "@drone/compute";
import { validateRemoteDirPath, validateRemoteFilePath } from "@drone/shared";
import type {
	RemoteDirListing,
	RemoteFilePreview,
	RemoteFilePullResult,
	RemoteFsEntry,
	RemoteMkdirResult,
} from "@gyoungwe/drone-contracts/nsh-protocol";
import type { SFTPWrapper, Stats } from "ssh2";
import { atomicWriteFile } from "../atomic-write";
import {
	buildRemoteFilePreview,
	joinRemotePath,
	listRemoteDirOpenSsh,
	mkdirRemoteOpenSsh,
	REMOTE_DIR_MAX_ENTRIES,
	REMOTE_FS_TIMEOUT_MS,
	REMOTE_PREVIEW_MAX_BYTES,
	REMOTE_PULL_MAX_BYTES,
	type RemoteFsExecTransport,
	readRemoteBytesOpenSsh,
	sanitizeRemoteError,
	sortRemoteEntries,
} from "./remote-fs-openssh";
import { type ComputeCredentialProvider, HostConcurrency, withTimeout } from "./runner-helpers";
import { resolveSafeLocalPath } from "./ssh-transfer-security";
import { Ssh2RunnerTransport } from "./ssh2-runner-transport";

const S_IFMT = 0o170000;
const S_IFLNK = 0o120000;
const S_IFREG = 0o100000;
const S_IFDIR = 0o040000;

const hostConcurrency = new Map<string, HostConcurrency>();

function withHostLimit<T>(hostId: string, fn: () => Promise<T>): Promise<T> {
	let limiter = hostConcurrency.get(hostId);
	if (!limiter) {
		limiter = new HostConcurrency();
		hostConcurrency.set(hostId, limiter);
	}
	return limiter.run(fn);
}

export interface RemoteFsOptions {
	readonly agentDir: string;
	readonly credentials?: ComputeCredentialProvider;
	readonly preferSsh2?: boolean;
	/** Test seam: inject a mock SFTP wrapper without opening a real SSH connection. */
	readonly sftpOverride?: SFTPWrapper;
	/** Test seam: inject a mock OpenSSH exec transport without spawning `ssh`. */
	readonly openSshTransport?: RemoteFsExecTransport;
}

function toSftpPath(validated: string): string {
	if (validated === "~/") return ".";
	return validated.startsWith("~/") ? validated.slice(2) : validated;
}

function modeToKind(mode: number): RemoteFsEntry["kind"] {
	const type = mode & S_IFMT;
	if (type === S_IFLNK) return "symlink";
	if (type === S_IFDIR) return "dir";
	if (type === S_IFREG) return "file";
	return "other";
}

function sftpLstat(sftp: SFTPWrapper, path: string): Promise<Stats> {
	return new Promise((resolve, reject) =>
		sftp.lstat(path, (err, stats) => (err ? reject(err) : resolve(stats))),
	);
}

function isSftpNotFound(error: unknown): boolean {
	const e = error as { code?: number | string } | null;
	return e?.code === 2 || e?.code === "ENOENT";
}

async function runWithSftp<T>(
	host: HostProfile,
	options: RemoteFsOptions,
	timeoutMs: number,
	fn: (sftp: SFTPWrapper) => Promise<T>,
): Promise<T> {
	if (options.sftpOverride) {
		return await withTimeout(fn(options.sftpOverride), timeoutMs, () => undefined);
	}
	const transport = new Ssh2RunnerTransport(
		host,
		{
			timeoutMs,
			...(options.credentials ? { credentials: options.credentials } : {}),
		},
		options.agentDir,
		"",
		"",
	);
	try {
		return await withTimeout(transport.withSftp(fn), timeoutMs, () => void transport.close());
	} finally {
		await transport.close();
	}
}

async function listSftp(hostId: string, dirPath: string, sftp: SFTPWrapper): Promise<RemoteDirListing> {
	const target = toSftpPath(dirPath);
	let stats: Stats;
	try {
		stats = await sftpLstat(sftp, target);
	} catch (error) {
		if (isSftpNotFound(error)) {
			return { hostId, path: dirPath, exists: false, entries: [], truncated: false };
		}
		throw error;
	}
	if ((stats.mode & S_IFMT) !== S_IFDIR) throw new Error("Remote path is not a directory");
	const rawEntries = await new Promise<Array<{ filename: string; attrs: Stats }>>((resolve, reject) =>
		sftp.readdir(target, (err, list) => (err ? reject(err) : resolve(list))),
	);
	const truncated = rawEntries.length > REMOTE_DIR_MAX_ENTRIES;
	const entries: RemoteFsEntry[] = rawEntries.slice(0, REMOTE_DIR_MAX_ENTRIES).map((item) => {
		const kind = modeToKind(item.attrs.mode);
		return {
			name: item.filename,
			path: joinRemotePath(dirPath, item.filename),
			kind,
			...(kind === "file" ? { size: item.attrs.size } : {}),
			...(typeof item.attrs.mtime === "number" ? { mtimeMs: item.attrs.mtime * 1000 } : {}),
		};
	});
	return { hostId, path: dirPath, exists: true, entries: sortRemoteEntries(entries), truncated };
}

async function readSftpBytes(
	filePath: string,
	maxBytes: number,
	strictMax: boolean,
	sftp: SFTPWrapper,
): Promise<{ data: Buffer; totalBytes: number; truncated: boolean }> {
	const target = toSftpPath(filePath);
	const stats = await sftpLstat(sftp, target);
	const type = stats.mode & S_IFMT;
	if (type === S_IFLNK) throw new Error("Refusing to read symbolic link");
	if (type !== S_IFREG) throw new Error("Remote path is not a regular file");
	const totalBytes = stats.size;
	if (strictMax && totalBytes > maxBytes) throw new Error("Remote file exceeds maximum size");
	if (totalBytes === 0 && !strictMax) return { data: Buffer.alloc(0), totalBytes: 0, truncated: false };
	const readEnd = strictMax ? maxBytes : Math.max(0, Math.min(totalBytes, maxBytes) - 1);
	let hitCap = false;
	const data = await new Promise<Buffer>((resolve, reject) => {
		const chunks: Buffer[] = [];
		let received = 0;
		let settled = false;
		const finish = (buf?: Buffer, err?: Error) => {
			if (settled) return;
			settled = true;
			if (err) reject(err);
			else resolve(buf ?? Buffer.alloc(0));
		};
		const stream = sftp.createReadStream(target, { start: 0, end: readEnd });
		stream.on("data", (chunk: Buffer) => {
			if (settled) return;
			const buf = Buffer.from(chunk);
			if (received + buf.byteLength > maxBytes) {
				if (strictMax) {
					const err = new Error("Remote file exceeds maximum size");
					stream.destroy(err);
					return finish(undefined, err);
				}
				if (maxBytes > received) chunks.push(buf.subarray(0, maxBytes - received));
				hitCap = true;
				stream.destroy();
				return finish(Buffer.concat(chunks));
			}
			received += buf.byteLength;
			chunks.push(buf);
		});
		stream.once("error", (err: unknown) =>
			finish(undefined, err instanceof Error ? err : new Error(String(err))),
		);
		stream.once("end", () => finish(Buffer.concat(chunks)));
		stream.once("close", () => finish(undefined, new Error("SFTP stream closed unexpectedly")));
	});
	const effectiveTotal = Math.max(totalBytes, data.byteLength + (hitCap ? 1 : 0));
	return {
		data,
		totalBytes: effectiveTotal,
		truncated: !strictMax && (hitCap || effectiveTotal > data.byteLength),
	};
}

async function mkdirSftp(dirPath: string, sftp: SFTPWrapper): Promise<RemoteMkdirResult> {
	const target = toSftpPath(dirPath);
	try {
		const stats = await sftpLstat(sftp, target);
		if ((stats.mode & S_IFMT) === S_IFDIR) return { created: false, path: dirPath };
		throw new Error("Remote path exists and is not a directory");
	} catch (error) {
		if (!isSftpNotFound(error)) throw error;
	}
	const parts = target.split("/").filter(Boolean);
	let current = target.startsWith("/") ? "/" : "";
	for (const part of parts) {
		current = current === "/" ? `/${part}` : current ? `${current}/${part}` : part;
		await new Promise<void>((resolve, reject) => {
			sftp.mkdir(current, (err) => {
				if (!err) return resolve();
				sftp.lstat(current, (statErr, st) =>
					!statErr && (st.mode & S_IFMT) === S_IFDIR ? resolve() : reject(err),
				);
			});
		});
	}
	return { created: true, path: dirPath };
}

function useSftp(host: HostProfile, options: RemoteFsOptions): boolean {
	if (options.sftpOverride) return true;
	if (options.openSshTransport) return false;
	return Boolean(options.preferSsh2) || host.transport !== "openssh";
}

export async function listRemoteDir(
	host: HostProfile,
	rawPath: string | undefined,
	options: RemoteFsOptions,
): Promise<RemoteDirListing> {
	const dirPath = validateRemoteDirPath(rawPath ?? "~/");
	return await withHostLimit(host.alias, async () => {
		try {
			if (useSftp(host, options)) {
				return await runWithSftp(host, options, REMOTE_FS_TIMEOUT_MS, (sftp) =>
					listSftp(host.alias, dirPath, sftp),
				);
			}
			return await listRemoteDirOpenSsh(host, dirPath, options.agentDir, options.openSshTransport);
		} catch (error) {
			throw new Error(sanitizeRemoteError(error, "Failed to list remote directory"));
		}
	});
}

export async function readRemoteFile(
	host: HostProfile,
	rawPath: string,
	rawMaxBytes: number | undefined,
	options: RemoteFsOptions,
): Promise<RemoteFilePreview> {
	const filePath = validateRemoteFilePath(rawPath);
	const maxBytes =
		typeof rawMaxBytes === "number" && Number.isFinite(rawMaxBytes) && rawMaxBytes > 0
			? Math.min(Math.floor(rawMaxBytes), REMOTE_PREVIEW_MAX_BYTES)
			: REMOTE_PREVIEW_MAX_BYTES;
	return await withHostLimit(host.alias, async () => {
		try {
			const res = useSftp(host, options)
				? await runWithSftp(host, options, REMOTE_FS_TIMEOUT_MS, (sftp) =>
						readSftpBytes(filePath, maxBytes, false, sftp),
					)
				: await readRemoteBytesOpenSsh(
						host,
						filePath,
						options.agentDir,
						maxBytes,
						false,
						options.openSshTransport,
					);
			return buildRemoteFilePreview(host.alias, filePath, res.data, res.totalBytes, res.truncated);
		} catch (error) {
			throw new Error(sanitizeRemoteError(error, "Failed to read remote file"));
		}
	});
}

export async function pullRemoteFile(
	host: HostProfile,
	input: { readonly remotePath: string; readonly projectDir: string; readonly localRelPath?: string },
	options: RemoteFsOptions,
): Promise<RemoteFilePullResult> {
	const remotePath = validateRemoteFilePath(input.remotePath);
	const relTarget = input.localRelPath?.trim() || posix.basename(remotePath);
	if (
		!relTarget ||
		relTarget === "." ||
		relTarget === ".." ||
		isAbsolute(relTarget) ||
		relTarget.startsWith("/") ||
		relTarget.startsWith("\\") ||
		/^[A-Za-z]:/u.test(relTarget) ||
		relTarget.endsWith("/") ||
		relTarget.endsWith("\\")
	)
		throw new Error("Invalid local relative path");
	const safeDest = await resolveSafeLocalPath(relTarget, [input.projectDir], "write", REMOTE_PULL_MAX_BYTES, {
		baseCwd: input.projectDir,
	});
	return await withHostLimit(host.alias, async () => {
		try {
			const res = useSftp(host, options)
				? await runWithSftp(host, options, 60_000, (sftp) =>
						readSftpBytes(remotePath, REMOTE_PULL_MAX_BYTES, true, sftp),
					)
				: await readRemoteBytesOpenSsh(
						host,
						remotePath,
						options.agentDir,
						REMOTE_PULL_MAX_BYTES,
						true,
						options.openSshTransport,
					);
			await mkdir(dirname(safeDest), { recursive: true });
			const verified = await resolveSafeLocalPath(
				safeDest,
				[input.projectDir],
				"write",
				REMOTE_PULL_MAX_BYTES,
			);
			await atomicWriteFile(verified, res.data, {
				mkdir: false,
				beforeCommit: async () => {
					await resolveSafeLocalPath(verified, [input.projectDir], "write", REMOTE_PULL_MAX_BYTES);
				},
			});
			return { localPath: verified, bytes: res.data.byteLength };
		} catch (error) {
			throw new Error(sanitizeRemoteError(error, "Failed to pull remote file"));
		}
	});
}

export async function mkdirRemote(
	host: HostProfile,
	rawPath: string,
	options: RemoteFsOptions,
): Promise<RemoteMkdirResult> {
	const dirPath = validateRemoteDirPath(rawPath);
	return await withHostLimit(host.alias, async () => {
		try {
			if (useSftp(host, options)) {
				return await runWithSftp(host, options, REMOTE_FS_TIMEOUT_MS, (sftp) => mkdirSftp(dirPath, sftp));
			}
			return await mkdirRemoteOpenSsh(host, dirPath, options.agentDir, options.openSshTransport);
		} catch (error) {
			throw new Error(sanitizeRemoteError(error, "Failed to create remote directory"));
		}
	});
}
