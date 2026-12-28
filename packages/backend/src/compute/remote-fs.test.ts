import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import type { HostProfile, TransportExecRequest, TransportExecResult } from "@drone/compute";
import type { SFTPWrapper, Stats } from "ssh2";
import { describe, expect, it } from "vitest";
import { listRemoteDir, mkdirRemote, pullRemoteFile, readRemoteFile } from "./remote-fs";
import type { RemoteFsExecTransport } from "./remote-fs-openssh";

const HOST: HostProfile = { alias: "hpc-test", host: "hpc.example.edu", transport: "openssh" };

function makeLocalPythonTransport(): RemoteFsExecTransport {
	return {
		async exec(request: TransportExecRequest): Promise<TransportExecResult> {
			return await new Promise((resolve, reject) => {
				const child = spawn(request.argv[0] ?? "python3", request.argv.slice(1), {
					stdio: ["pipe", "pipe", "pipe"],
					shell: false,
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
	await symlink(join(remoteDir, "notes.txt"), join(remoteDir, "link.txt"));
	return { root, remoteDir, projectDir, outsideDir };
}

describe("remote-fs OpenSSH stdin-JSON transport", () => {
	it("lists dirs without following symlinks and previews text, 512KiB truncation, binary, and images", async () => {
		const { root, remoteDir } = await createRemoteFixture();
		const opts = { agentDir: root, openSshTransport: makeLocalPythonTransport() };
		try {
			const listing = await listRemoteDir(HOST, remoteDir, opts);
			expect(listing.exists).toBe(true);
			expect(listing.entries[0]).toMatchObject({ name: "sub", kind: "dir" });
			expect(listing.entries.find((e) => e.name === "link.txt")?.kind).toBe("symlink");
			expect((await listRemoteDir(HOST, join(remoteDir, "missing"), opts)).exists).toBe(false);

			const textPrev = await readRemoteFile(HOST, join(remoteDir, "notes.txt"), undefined, opts);
			expect(textPrev).toMatchObject({ content: "hello remote world", binary: false, truncated: false });

			const truncPrev = await readRemoteFile(HOST, join(remoteDir, "big.txt"), undefined, opts);
			expect(truncPrev).toMatchObject({ truncated: true, bytes: 512 * 1024, totalBytes: 600 * 1024 });

			const binPrev = await readRemoteFile(HOST, join(remoteDir, "blob.bin"), undefined, opts);
			expect(binPrev).toMatchObject({ binary: true, content: "" });
			expect(binPrev.dataUrl).toBeUndefined();

			const imgPrev = await readRemoteFile(HOST, join(remoteDir, "plot.png"), undefined, opts);
			expect(imgPrev.dataUrl).toMatch(/^data:image\/png;base64,/u);
			await expect(readRemoteFile(HOST, join(remoteDir, "link.txt"), undefined, opts)).rejects.toThrow(
				/symbolic link/iu,
			);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("creates remote dirs idempotently and blocks traversal or symlink escape on pullRemoteFile", async () => {
		const { root, remoteDir, projectDir, outsideDir } = await createRemoteFixture();
		const opts = { agentDir: root, openSshTransport: makeLocalPythonTransport() };
		try {
			expect(await mkdirRemote(HOST, join(remoteDir, "new-run/out"), opts)).toEqual({
				created: true,
				path: join(remoteDir, "new-run/out"),
			});
			expect(await mkdirRemote(HOST, join(remoteDir, "new-run/out"), opts)).toEqual({
				created: false,
				path: join(remoteDir, "new-run/out"),
			});

			const pulled = await pullRemoteFile(
				HOST,
				{ remotePath: join(remoteDir, "notes.txt"), projectDir, localRelPath: "pulled/notes.txt" },
				opts,
			);
			expect(pulled.bytes).toBe(18);
			expect(await readFile(pulled.localPath, "utf8")).toBe("hello remote world");

			await expect(
				pullRemoteFile(
					HOST,
					{ remotePath: join(remoteDir, "notes.txt"), projectDir, localRelPath: "../outside/escape.txt" },
					opts,
				),
			).rejects.toThrow();

			await symlink(outsideDir, join(projectDir, "escape-link"));
			await expect(
				pullRemoteFile(
					HOST,
					{ remotePath: join(remoteDir, "notes.txt"), projectDir, localRelPath: "escape-link/pwn.txt" },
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
});
