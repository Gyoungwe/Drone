import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import type { HostProfile, TransportExecRequest, TransportExecResult } from "@drone/compute";
import type { SFTPWrapper, Stats } from "ssh2";
import { describe, expect, it } from "vitest";
import { listRemoteDir, mkdirRemote, pullRemoteFile, readRemoteFile } from "./remote-fs";
import {
	REMOTE_FS_PYTHON_SCRIPT,
	type RemoteFsExecTransport,
	sanitizeRemoteError,
} from "./remote-fs-openssh";
import { Ssh2RunnerTransport } from "./ssh2-runner-transport";

const HOST: HostProfile = { alias: "hpc-test", host: "hpc.example.edu", transport: "openssh" };

function makeLocalPythonTransport(homeDir: string): RemoteFsExecTransport {
	return {
		async exec(request: TransportExecRequest): Promise<TransportExecResult> {
			const bin = process.platform === "win32" ? "python" : (request.argv[0] ?? "python3");
			return await new Promise((resolve, reject) => {
				const child = spawn(bin, request.argv.slice(1), {
					stdio: ["pipe", "pipe", "pipe"],
					shell: false,
					env: { ...process.env, HOME: homeDir, USERPROFILE: homeDir },
				});
				const out: Buffer[] = [];
				const err: Buffer[] = [];
				child.stdout.on("data", (c: Buffer) => out.push(c));
				child.stderr.on("data", (c: Buffer) => err.push(c));
				child.once("error", reject);
				child.once("close", (code) =>
					resolve({ exitCode: code ?? 1, stdout: Buffer.concat(out), stderr: Buffer.concat(err) }),
				);
				child.stdin.end(request.stdin ?? "");
			});
		},
		async close() {
			return undefined;
		},
	};
}

async function createRemoteFixture() {
	const root = await mkdtemp(join(tmpdir(), "drone-remotefs-"));
	const remoteDir = join(root, "remote");
	const projectDir = join(root, "project");
	const outsideDir = join(root, "outside");
	await mkdir(join(remoteDir, "sub"), { recursive: true });
	await mkdir(projectDir, { recursive: true });
	await mkdir(outsideDir, { recursive: true });
	await writeFile(join(remoteDir, "notes.txt"), "hello remote world");
	await writeFile(join(remoteDir, "big.txt"), "x".repeat(600 * 1024));
	await writeFile(join(remoteDir, "blob.bin"), Buffer.from([0x00, 0x01, 0x02, 0xff]));
	await writeFile(join(remoteDir, "plot.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
	let hasFileSymlink = true;
	try {
		await symlink(join(remoteDir, "notes.txt"), join(remoteDir, "link.txt"));
	} catch (error) {
		if (process.platform === "win32" && (error as NodeJS.ErrnoException).code === "EPERM") {
			hasFileSymlink = false;
		} else {
			throw error;
		}
	}
	return { root, remoteDir, projectDir, outsideDir, hasFileSymlink };
}

describe("remote-fs OpenSSH stdin-JSON transport", () => {
	it("lists dirs without following symlinks and previews text, 512KiB truncation, binary, and images", async () => {
		const { root, hasFileSymlink } = await createRemoteFixture();
		const opts = { agentDir: root, openSshTransport: makeLocalPythonTransport(root) };
		try {
			const listing = await listRemoteDir(HOST, "~/remote", opts);
			expect(listing.exists).toBe(true);
			expect(listing.entries[0]).toMatchObject({ name: "sub", kind: "dir" });
			if (hasFileSymlink) {
				expect(listing.entries.find((e) => e.name === "link.txt")?.kind).toBe("symlink");
			}
			expect((await listRemoteDir(HOST, "~/remote/missing", opts)).exists).toBe(false);

			const textPrev = await readRemoteFile(HOST, "~/remote/notes.txt", undefined, opts);
			expect(textPrev).toMatchObject({ content: "hello remote world", binary: false, truncated: false });

			const truncPrev = await readRemoteFile(HOST, "~/remote/big.txt", undefined, opts);
			expect(truncPrev).toMatchObject({ truncated: true, bytes: 512 * 1024, totalBytes: 600 * 1024 });

			const binPrev = await readRemoteFile(HOST, "~/remote/blob.bin", undefined, opts);
			expect(binPrev).toMatchObject({ binary: true, content: "" });
			expect(binPrev.dataUrl).toBeUndefined();

			const imgPrev = await readRemoteFile(HOST, "~/remote/plot.png", undefined, opts);
			expect(imgPrev.dataUrl).toMatch(/^data:image\/png;base64,/u);
			if (hasFileSymlink) {
				await expect(readRemoteFile(HOST, "~/remote/link.txt", undefined, opts)).rejects.toThrow(
					/symbolic link/iu,
				);
			}
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("creates remote dirs idempotently and blocks traversal or symlink escape on pullRemoteFile", async () => {
		const { root, projectDir, outsideDir } = await createRemoteFixture();
		const opts = { agentDir: root, openSshTransport: makeLocalPythonTransport(root) };
		try {
			expect(await mkdirRemote(HOST, "~/remote/new-run/out", opts)).toEqual({
				created: true,
				path: "~/remote/new-run/out",
			});
			expect(await mkdirRemote(HOST, "~/remote/new-run/out", opts)).toEqual({
				created: false,
				path: "~/remote/new-run/out",
			});

			const pulled = await pullRemoteFile(
				HOST,
				{ remotePath: "~/remote/notes.txt", projectDir, localRelPath: "pulled/notes.txt" },
				opts,
			);
			expect(pulled.bytes).toBe(18);
			expect(await readFile(pulled.localPath, "utf8")).toBe("hello remote world");

			await expect(
				pullRemoteFile(
					HOST,
					{ remotePath: "~/remote/notes.txt", projectDir, localRelPath: "../outside/escape.txt" },
					opts,
				),
			).rejects.toThrow();

			await symlink(
				outsideDir,
				join(projectDir, "escape-link"),
				process.platform === "win32" ? "junction" : "dir",
			);
			await expect(
				pullRemoteFile(
					HOST,
					{ remotePath: "~/remote/notes.txt", projectDir, localRelPath: "escape-link/pwn.txt" },
					opts,
				),
			).rejects.toThrow();
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});
});

describe("remote-fs SFTP transport path", () => {
	it("reads via SFTP wrapper and caps directory listing at 500 entries", async () => {
		const dirStats = { mode: 0o040755, size: 4096, mtime: 1_700_000_000 } as Stats;
		const fileStats = { mode: 0o100644, size: 11, mtime: 1_700_000_000 } as Stats;
		const mockSftp = {
			lstat: (path: string, cb: (err: Error | null, stats?: Stats) => void) => {
				if (path === "/work") return cb(null, dirStats);
				if (path === "/work/a.txt") return cb(null, fileStats);
				cb(Object.assign(new Error("ENOENT"), { code: 2 }));
			},
			readdir: (_path: string, cb: (err: Error | null, list?: unknown[]) => void) => {
				const list = Array.from({ length: 505 }, (_, i) => ({
					filename: `file-${String(i).padStart(3, "0")}.txt`,
					attrs: fileStats,
				}));
				cb(null, list);
			},
			createReadStream: () => Readable.from([Buffer.from("hello sftp!")]),
		} as unknown as SFTPWrapper;

		const list = await listRemoteDir({ ...HOST, transport: "builtin-ssh" }, "/work", {
			agentDir: tmpdir(),
			sftpOverride: mockSftp,
		});
		expect(list).toMatchObject({ exists: true, truncated: true });
		expect(list.entries).toHaveLength(500);

		const prev = await readRemoteFile({ ...HOST, transport: "builtin-ssh" }, "/work/a.txt", undefined, {
			agentDir: tmpdir(),
			sftpOverride: mockSftp,
		});
		expect(prev).toMatchObject({ content: "hello sftp!", binary: false, truncated: false, bytes: 11 });
	});

	it("truncates oversized SFTP preview streams, rejects growing strict pull, and fails on unexpected close", async () => {
		const fileStats = { mode: 0o100644, size: 100, mtime: 1_700_000_000 } as Stats;
		const oversizedStreamSftp = {
			lstat: (_p: string, cb: (err: Error | null, stats?: Stats) => void) => cb(null, fileStats),
			createReadStream: () => Readable.from([Buffer.from("a".repeat(20)), Buffer.from("b".repeat(20))]),
		} as unknown as SFTPWrapper;
		const prev = await readRemoteFile({ ...HOST, transport: "builtin-ssh" }, "/work/a.txt", 16, {
			agentDir: tmpdir(),
			sftpOverride: oversizedStreamSftp,
		});
		expect(prev).toMatchObject({ bytes: 16, truncated: true, content: "a".repeat(16) });

		const root = await mkdtemp(join(tmpdir(), "drone-sftp-close-"));
		try {
			const closedEarlySftp = {
				lstat: (_p: string, cb: (err: Error | null, stats?: Stats) => void) => cb(null, fileStats),
				createReadStream: () => {
					const em = new EventEmitter() as EventEmitter & { destroy: () => void };
					em.destroy = () => undefined;
					queueMicrotask(() => em.emit("close"));
					return em;
				},
			} as unknown as SFTPWrapper;
			await expect(
				readRemoteFile({ ...HOST, transport: "builtin-ssh" }, "/work/a.txt", 16, {
					agentDir: root,
					sftpOverride: closedEarlySftp,
				}),
			).rejects.toThrow(/closed unexpectedly/iu);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});
});

describe("remote-fs adversarial security regressions", () => {
	it("rejects absolute localRelPath, Windows drive, .git/.pi, trailing slash, existing dir, and symlinked remote mkdir parent", async () => {
		const { root, remoteDir, projectDir, outsideDir } = await createRemoteFixture();
		const transport = makeLocalPythonTransport(root);
		const opts = { agentDir: root, openSshTransport: transport };
		try {
			await mkdir(join(projectDir, "existing-dir"), { recursive: true });
			for (const badRel of [
				join(projectDir, "abs.txt"),
				"C:\\evil.txt",
				"sub/",
				".git/config",
				".pi/project-space.json",
				"existing-dir",
			]) {
				await expect(
					pullRemoteFile(HOST, { remotePath: "~/remote/notes.txt", projectDir, localRelPath: badRel }, opts),
					`expected reject for localRelPath=${badRel}`,
				).rejects.toThrow();
			}

			await symlink(
				outsideDir,
				join(remoteDir, "sym-parent"),
				process.platform === "win32" ? "junction" : "dir",
			);
			await expect(mkdirRemote(HOST, "~/remote/sym-parent/created", opts)).rejects.toThrow(/symbolic link/iu);

			const pyRes = await transport.exec({
				argv: ["python3", "-c", REMOTE_FS_PYTHON_SCRIPT],
				stdin: JSON.stringify({ op: "read", path: "~/remote/../outside/secret", maxBytes: -1 }),
			});
			expect(JSON.parse(Buffer.from(pyRes.stdout).toString("utf8"))).toMatchObject({ code: "bad_path" });

			const sanitized = sanitizeRemoteError(
				new Error(
					"fail password=secret123 -----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY----- ~/.ssh/id_ed25519",
				),
			);
			expect(sanitized).not.toContain("secret123");
			expect(sanitized).not.toContain("PRIVATE KEY");
			expect(sanitized).not.toContain("id_ed25519");
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("preserves host profile fields (host, port, username, hostKeyFingerprint) in Ssh2RunnerTransport final hop", async () => {
		const captured: HostProfile[] = [];
		const host: HostProfile = {
			alias: "gpu-01",
			host: "10.0.0.9",
			port: 2222,
			username: "bio",
			hostKeyFingerprint: "SHA256:expected",
			transport: "builtin-ssh",
		};
		const transport = new Ssh2RunnerTransport(host, {}, tmpdir(), "", "");
		(
			transport as unknown as {
				connectClient: (profile: HostProfile) => Promise<never>;
			}
		).connectClient = async (profile: HostProfile) => {
			captured.push(profile);
			throw new Error("stop-after-capture");
		};
		await expect(transport.withSftp(async () => undefined)).rejects.toThrow("stop-after-capture");
		expect(captured[0]).toEqual(host);
		await transport.close();
	});
});
