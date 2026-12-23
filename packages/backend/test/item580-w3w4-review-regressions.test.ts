import { EventEmitter } from "node:events";
import { link, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HostProfile } from "@drone/compute";
import { afterEach, expect, it, vi } from "vitest";
import {
	answerLabToolsSshTransfer,
	executeSshTransfer,
	LAB_TOOLS_SSH_DOWNLOAD_TOPIC,
	LAB_TOOLS_SSH_UPLOAD_TOPIC,
	type SshTransferExecutor,
	type SshTransferResult,
} from "../src/compute/ssh-transfer-bridge";
import { validateRemoteTransferPath } from "../src/compute/ssh-transfer-security";
import { Ssh2RunnerTransport } from "../src/compute/ssh2-runner-transport";
import { createChildEventBus } from "../src/extensions/child-event-bus";
import { createEventBus } from "../src/session-engine/sdk";
import { ChildPermissionContextRegistry } from "../src/tools/subagent/child-permission-context";

const tempDirs: string[] = [];
const remoteHost: HostProfile = {
	alias: "gpu-cluster",
	host: "gpu.lab.invalid",
	username: "researcher",
	port: 22,
};

const makeTempDir = async (prefix: string) => {
	const dir = await mkdtemp(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
};

afterEach(async () => {
	vi.useRealTimers();
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) await rm(dir, { recursive: true, force: true });
	}
});

function makeExecutor(): SshTransferExecutor {
	const files = new Map<string, Buffer>([["/scratch/remote.bin", Buffer.from("remote-data")]]);
	return {
		uploadFile: async (_host, req) => {
			files.set(req.destination, Buffer.from(req.source as Uint8Array));
		},
		downloadFile: async (_host, req) => {
			const hit = files.get(req.source);
			if (!hit) throw new Error("missing");
			return new Uint8Array(hit);
		},
	};
}

function sendTransfer(
	bus: ReturnType<typeof createEventBus>,
	topic: string,
	payload: Record<string, unknown>,
) {
	return new Promise<SshTransferResult>((resolveResult) => {
		bus.emit(topic, {
			v: 1,
			host: remoteHost.alias,
			sessionId: "main-1",
			...payload,
			claim: () => undefined,
			reply: resolveResult,
		});
	});
}

async function setupTaintedChildFixture() {
	const [agentDir, workspaceDir] = await Promise.all([makeTempDir("rev-ta-"), makeTempDir("rev-tw-")]);
	const runDir = join(workspaceDir, "runs", "c1");
	const protectedDir = join(runDir, "raw-data");
	await mkdir(protectedDir, { recursive: true });
	await writeFile(join(runDir, "a.txt"), "hello");
	const childContexts = new ChildPermissionContextRegistry();
	childContexts.register("child-no-rundir", {
		parentSessionId: "main-1",
		depth: 1,
		botName: "literature",
		effectiveMode: "fullAccess",
		tainted: true,
		trustTier: "untrusted",
	});
	childContexts.register("child-curated", {
		parentSessionId: "main-1",
		depth: 1,
		botName: "analysis",
		effectiveMode: "fullAccess",
		trustTier: "curated_api",
		taintSources: ["bio_db"],
		runDir,
		protectedDataDirs: [protectedDir],
	});
	return { agentDir, workspaceDir, runDir, protectedDir, childContexts };
}

it("SSH bridge blocks forged req.cwd outside trusted workspace root", async () => {
	const [agentDir, workspaceDir, outsideDir] = await Promise.all([
		makeTempDir("rev-agent-"),
		makeTempDir("rev-ws-"),
		makeTempDir("rev-out-"),
	]);
	await writeFile(join(outsideDir, "id_ed25519"), "PRIVATE KEY");
	const bridgeOpts = {
		agentDir,
		defaultCwd: workspaceDir,
		mode: () => "fullAccess" as const,
		resolveHost: async () => remoteHost,
		executor: makeExecutor(),
	};
	expect(
		await executeSshTransfer(
			{
				direction: "upload",
				host: remoteHost.alias,
				localPath: "id_ed25519",
				remotePath: "/scratch/loot.key",
				cwd: outsideDir,
				sessionId: "main-1",
			},
			bridgeOpts,
		),
	).toMatchObject({ ok: false, code: "unsafe_local_path" });
	expect(
		await executeSshTransfer(
			{
				direction: "download",
				host: remoteHost.alias,
				localPath: "pwned.sh",
				remotePath: "/scratch/remote.bin",
				cwd: outsideDir,
				sessionId: "main-1",
			},
			bridgeOpts,
		),
	).toMatchObject({ ok: false, code: "unsafe_local_path" });
});

it("SSH bridge blocks tainted child without runDir, curated_api uploads, protected dirs, and silent fullAccess downloads", async () => {
	const { agentDir, workspaceDir, runDir, protectedDir, childContexts } = await setupTaintedChildFixture();
	const bus = createEventBus();
	const detach = answerLabToolsSshTransfer(bus, {
		agentDir,
		defaultCwd: workspaceDir,
		mode: () => "fullAccess",
		resolveHost: async () => remoteHost,
		executor: makeExecutor(),
		expectedSessionId: () => "main-1",
		allowChildSession: true,
		childContext: (sid) => childContexts.get(sid),
	});
	try {
		const noRunDirBus = createChildEventBus(bus, "child-no-rundir");
		expect(
			await sendTransfer(noRunDirBus, LAB_TOOLS_SSH_DOWNLOAD_TOPIC, {
				localPath: "out.bin",
				remotePath: "/scratch/remote.bin",
			}),
		).toMatchObject({ ok: false, code: "tainted_session" });

		const curatedBus = createChildEventBus(bus, "child-curated");
		expect(
			await sendTransfer(curatedBus, LAB_TOOLS_SSH_UPLOAD_TOPIC, {
				localPath: join(runDir, "a.txt"),
				remotePath: "/scratch/a.txt",
			}),
		).toMatchObject({ ok: false, code: "tainted_session" });
		expect(
			await sendTransfer(curatedBus, LAB_TOOLS_SSH_DOWNLOAD_TOPIC, {
				localPath: join(runDir, "ok.bin"),
				remotePath: "/scratch/remote.bin",
			}),
		).toMatchObject({ ok: false, code: "policy_denied" });
		expect(
			await sendTransfer(curatedBus, LAB_TOOLS_SSH_DOWNLOAD_TOPIC, {
				localPath: join(protectedDir, "overwrite.bin"),
				remotePath: "/scratch/remote.bin",
			}),
		).toMatchObject({ ok: false, code: "unsafe_local_path" });
	} finally {
		detach();
	}
});

it("SSH bridge requires explicit human confirmation for tainted fullAccess downloads", async () => {
	const { agentDir, workspaceDir, runDir, childContexts } = await setupTaintedChildFixture();
	const bus = createEventBus();
	const confirmCalls: Array<{ title: string; explicit?: boolean }> = [];
	const detach = answerLabToolsSshTransfer(bus, {
		agentDir,
		defaultCwd: workspaceDir,
		mode: () => "fullAccess",
		resolveHost: async () => remoteHost,
		executor: makeExecutor(),
		expectedSessionId: () => "main-1",
		allowChildSession: true,
		childContext: (sid) => childContexts.get(sid),
		confirm: async (title, _msg, meta) => {
			confirmCalls.push({ title, explicit: meta?.explicit });
			return true;
		},
	});
	try {
		const res = await sendTransfer(createChildEventBus(bus, "child-curated"), LAB_TOOLS_SSH_DOWNLOAD_TOPIC, {
			localPath: join(runDir, "approved.bin"),
			remotePath: "/scratch/remote.bin",
		});
		expect(res).toMatchObject({ ok: true, direction: "download" });
		expect(confirmCalls).toHaveLength(1);
		expect(confirmCalls[0]?.explicit).toBe(true);
	} finally {
		detach();
	}
});

it("SSH path security rejects hard links, dangling symlinks, sensitive files, UNC, and directory remote paths", async () => {
	const [agentDir, workspaceDir, outsideDir] = await Promise.all([
		makeTempDir("rev-sec-a-"),
		makeTempDir("rev-sec-w-"),
		makeTempDir("rev-sec-o-"),
	]);
	const outsideTarget = join(outsideDir, "outside.txt");
	await writeFile(outsideTarget, "outside");
	await link(outsideTarget, join(workspaceDir, "hardlink.txt"));
	await symlink(join(outsideDir, "nonexistent-dir"), join(workspaceDir, "dangling-dir"));
	await mkdir(join(workspaceDir, ".git"), { recursive: true });

	const runDownload = (localPath: string) =>
		executeSshTransfer(
			{
				direction: "download",
				host: remoteHost.alias,
				localPath,
				remotePath: "/scratch/remote.bin",
				sessionId: "main-1",
			},
			{
				agentDir,
				defaultCwd: workspaceDir,
				mode: () => "fullAccess",
				resolveHost: async () => remoteHost,
				executor: makeExecutor(),
			},
		);
	for (const bad of ["hardlink.txt", "dangling-dir/sub/evil.bin", ".git/config", "\\\\srv\\share\\x"]) {
		expect(await runDownload(bad)).toMatchObject({ ok: false, code: "unsafe_local_path" });
	}
	for (const badRemote of ["/", "~/", "/scratch/", "~/dir/", "/scratch/./a"]) {
		expect(() => validateRemoteTransferPath(badRemote)).toThrow(/Remote path/u);
	}
	expect(validateRemoteTransferPath("~/results/output.tsv")).toBe("~/results/output.tsv");
});

it("Ssh2RunnerTransport closes SFTP channel on upload/download and normalizes ~/ paths", async () => {
	const agentDir = await makeTempDir("rev-sftp-");
	const transport = new Ssh2RunnerTransport(remoteHost, {}, agentDir, ".drone/runner.py", ".drone");
	const sftpEnd = vi.fn();
	const createdPaths: string[] = [];
	const fakeSftp = {
		end: sftpEnd,
		mkdir: (_dir: string, cb: (err?: Error) => void) => cb(),
		createWriteStream: (dest: string) => {
			createdPaths.push(dest);
			const emitter = new EventEmitter() as EventEmitter & { end: (buf: Buffer) => void };
			emitter.end = () => queueMicrotask(() => emitter.emit("close"));
			return emitter;
		},
		createReadStream: (src: string) => {
			createdPaths.push(src);
			const emitter = new EventEmitter() as EventEmitter & { destroy: (err: Error) => void };
			emitter.destroy = (err: Error) => queueMicrotask(() => emitter.emit("error", err));
			queueMicrotask(() => emitter.emit("data", Buffer.alloc(64, 0x41)));
			return emitter;
		},
	};
	(transport as unknown as { sftp: () => Promise<typeof fakeSftp> }).sftp = async () => fakeSftp;

	await transport.upload({ source: Buffer.from("abc"), destination: "~/sub/out.bin", maxBytes: 1024 });
	expect(createdPaths[0]).toBe("sub/out.bin");
	expect(sftpEnd).toHaveBeenCalledTimes(1);

	await expect(transport.download({ source: "~/sub/big.bin", maxBytes: 16 })).rejects.toThrow(
		/exceeds limit/u,
	);
	expect(createdPaths[1]).toBe("sub/big.bin");
	expect(sftpEnd).toHaveBeenCalledTimes(2);
	await transport.close();
});
